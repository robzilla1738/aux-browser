import AuxCore
import AuxRemote
import Foundation
import Testing
@testable import Aux

@MainActor
struct MacSpaceOwnershipTests {
    private let page = URL(string: "https://example.test/")!
    private func space(_ id: String, name: String, order: Int? = nil, tabs: [String] = []) -> RemoteMacSpace {
        RemoteMacSpace(id: id, label: name, tabs: tabs.map { RemoteMacTab(id: $0, url: page, title: $0) },
                       profileID: "Default", spaceID: id, order: order)
    }

    @Test func remoteSwatchesUseTheSameAuraAsTheDesktopWithoutOverwritingCustomColors() {
        #expect(MacSpaceInventory.theme(for: "#1f62ff") == ThemePreset.named("Tide")?.theme)
        #expect(MacSpaceInventory.theme(for: "#ff9200") == ThemePreset.named("Amber")?.theme)
        #expect(MacSpaceInventory.theme(for: "#234567")?.tint == RGBColor(hex: "#234567"))
        #expect(MacSpaceInventory.theme(for: nil) == nil)
    }

    @Test func orderedDirectoryWinsOverNineProfileLocalMainsAndKeepsEveryOpenPage() {
        let owner = MacSpaceOwner(account: "user", host: "laptop")
        var rows = (1...9).map { space("shadow-\($0)", name: "Main", tabs: ["\($0)"]) }
        rows += [
            space("b", name: "Main", order: 1, tabs: ["b1"]),
            space("a", name: "Main", order: 0, tabs: ["a1"]),
            space("b", name: "Main", order: 1, tabs: ["b1", "b2"]),
            RemoteMacSpace(id: "legacy", label: "Main", tabs: [RemoteMacTab(id: "a1", url: page, title: "duplicate")]),
        ]
        let directory = MacSpaceInventory(owner: owner, rows: rows)
        #expect(directory.spaces.map(\.id) == ["a", "b"])
        #expect(directory.spaces.map(\.displayName) == ["Main", "Main"])
        #expect(directory.spaces.last?.tabs.map(\.id) == ["b1", "b2"])
        #expect(directory.otherTabs.map(\.id) == (1...9).map(String.init))
        #expect(directory.browse.map(\.id) == ["a", "b"].map { owner.id(for: $0) })
        #expect(directory.remote(for: owner.id(for: "b"))?.profileID == "Default")
        let legacy = MacSpaceInventory(owner: owner, rows: [RemoteMacSpace(id: "p", label: "Original", tabs: [])])
        #expect(legacy.spaces.map(\.id) == ["p"])
    }

    @Test func threeMacCachesKeepSeparateSelectionsTabsAndShortcutsAndMigrateOnlyUnambiguousData() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let url = folder.appending(path: "tabs.json")
        let cache = MacTabsCache(file: url)
        let hosts = ["studio", "air", "mini"]
        let owners = hosts.map { MacSpaceOwner(account: "user", host: $0) }
        var state = LocalState.initial
        let local = state.spaces[0]
        let rawIDs = ["shared", "only-studio", "only-air", "only-mini", local.id, "orphan"]
        state.tabs = rawIDs.map { SavedTab(spaceID: $0, kind: .web(page), title: $0) }
        state.pins = rawIDs.map { LinkPin(id: $0, spaceID: $0, title: $0, url: page, order: 0) }
        state.themeOverrides["only-air"] = ThemePreset.standard.theme
        for owner in owners {
            let rows = [space("shared", name: "Work", order: 0),
                        space("only-" + owner.host, name: owner.host, order: 1),
                        space("orphan", name: "Main")]
            await cache.save(rows, account: owner.account, host: owner.host)
        }
        let relaunched = MacTabsCache(file: url)
        let unique = await relaunched.uniqueOwners()
        #expect(unique.count == 3)
        #expect(unique["shared"] == nil)
        #expect(unique["orphan"] == nil)
        let changed = state.migrateMacSpaces(unique)
        let repeated = state.migrateMacSpaces(unique)
        #expect(changed && !repeated)
        let recovered = try JSONDecoder().decode(LocalState.self, from: JSONEncoder().encode(state))
        #expect(recovered.tabs.map(\.id) == state.tabs.map(\.id))
        #expect(recovered.tabs.map(\.spaceID) == recovered.pins.map(\.spaceID))
        #expect(recovered.tabs[0].spaceID == "shared")
        #expect(recovered.tabs[4].spaceID == local.id)
        #expect(recovered.tabs[5].spaceID == "orphan")
        #expect(recovered.themeOverrides[owners[1].id(for: "only-air")] != nil)
        var links: Set<URL> = []
        for (index, owner) in owners.enumerated() {
            let entry = await relaunched.load(account: owner.account, host: owner.host)
            let restored = try #require(entry)
            let directory = MacSpaceInventory(owner: owner, rows: restored.spaces)
            let selected = try #require(directory.resolve("shared", local: state.spaces))
            #expect(selected == owner.id(for: "shared"))
            #expect(directory.resolve(local.id, local: state.spaces) == local.id)
            #expect(directory.resolve(owners[(index + 1) % 3].id(for: "shared"), local: state.spaces) == nil)
            #expect(directory.resolve(MacSpaceOwner(account: "another", host: owner.host).id(for: "shared"), local: state.spaces) == nil)
            #expect(directory.remote(for: recovered.tabs[index + 1].spaceID)?.label == owner.host)
            let actions = HomeShortcut.actions(spaces: directory.browse, activeID: selected, recent: [], order: [])
            links.insert(try #require(actions.first?.url))
        }
        #expect(links.count == 3)
    }

    @Test func legacySelectionResolvesWithoutConflatingPhoneAndMacWork() throws {
        let filename = "aux-state-test-\(UUID().uuidString).json"
        let store = StateStore(filename: filename)
        let oldHost = UserDefaults.standard.string(forKey: "remote.host")
        defer {
            UserDefaults.standard.set(oldHost, forKey: "remote.host")
            store.remoteSpaceIDs = [:]
            try? FileManager.default.removeItem(at: URL.applicationSupportDirectory.appending(path: filename))
        }
        let mac = RemoteDemo.spaces[1]
        store.remoteSpaceIDs = ["u1": ["h1": mac.id]]
        let model = AppModel(store: store)
        model.remote.loadDemo("ready")
        #expect(model.activeRemoteSpace?.id == mac.id)
        #expect(model.activeSpace.id != mac.id)
        #expect(Set(model.menuSpaces.map(\.name)).count == model.spaces.count)
        let before = model.activeSpace.id
        model.switchSpace(to: MacSpaceOwner(account: "u1", host: "h2").id(for: mac.id))
        #expect(model.activeSpace.id == before)
        let local = try #require(model.state.spaces.last)
        model.switchSpace(to: local.id)
        #expect(model.activeRemoteSpace == nil)
        #expect(model.activeSpace.id == local.id)
        model.switchSpace(to: mac.id)
        #expect(model.activeSpace.id == before)
        #expect(store.remoteSpaceIDs["u1"]?["h1"] == before)
        store.flush(model.state)
    }
}
