import AuxCore
import AuxRemote
import Foundation

/// The same Space ID can legitimately exist on several Macs. Only send raw IDs across the wire.
struct MacSpaceOwner: Hashable, Sendable {
    let account: String
    let host: String

    private static let prefix = "aux-mac-v1:"
    private static func component(_ text: String) -> String { Data(text.utf8).base64EncodedString() }

    var key: String { Self.prefix + Self.component(account) + ":" + Self.component(host) }
    func id(for raw: String) -> String { key + ":" + Self.component(raw) }
    static func isScoped(_ id: String) -> Bool { id.hasPrefix(prefix) }
}

/// Cache and live tabs.list use the same parser. The organization order identifies directory entries on 805.
/// An isolated profile's private copy of the default Space can have its own ID and name but no directory order.
struct MacSpaceInventory: Sendable {
    let owner: MacSpaceOwner
    let spaces: [RemoteMacSpace]
    let browse: [LinkSpace]
    let otherTabs: [RemoteMacTab]

    static func directory(in rows: [RemoteMacSpace]) -> [RemoteMacSpace] {
        let ordered = rows.contains { $0.order != nil }
        let named = rows.contains { $0.spaceID != nil }
        return rows.filter { ordered ? $0.order != nil : !named || $0.spaceID != nil }
            .sorted { ($0.order ?? .max) < ($1.order ?? .max) }
    }

    init(owner: MacSpaceOwner, rows: [RemoteMacSpace]) {
        self.owner = owner
        let directory = Self.directory(in: rows)
        var ids: Set<String> = []
        var resolved: [RemoteMacSpace] = []
        let groups = Dictionary(grouping: rows, by: \.id)
        for var space in directory where ids.insert(space.id).inserted {
            if let copies = groups[space.id], copies.count > 1 {
                if let live = copies.first(where: \.isLoaded) {
                    space.isLoaded = true
                    space.profileID = live.profileID
                }
                space.tabs = Self.unique(copies.flatMap(\.tabs))
                space.folders = Self.unique(copies.flatMap(\.folders))
                space.pins = Self.unique(copies.flatMap(\.pins))
            }
            resolved.append(space)
        }
        spaces = resolved
        browse = resolved.enumerated().map { index, space in
            LinkSpace(id: owner.id(for: space.id), name: space.displayName, icon: space.icon,
                      theme: Self.theme(for: space.colorHex),
                      order: space.order ?? index)
        }
        let listed = Set(resolved.flatMap { $0.tabs.map(\.id) })
        otherTabs = Self.unique(rows.filter { !ids.contains($0.id) }.flatMap(\.tabs).filter { !listed.contains($0.id) })
    }

    /// tabs.list carries the Mac’s swatch, not the whole background. Restore the corresponding
    /// light and dark Aura stops instead of flooding the entire phone with the accent color.
    static func theme(for swatch: String?) -> SpaceTheme? {
        guard let swatch, let tint = RGBColor(hex: swatch) else { return nil }
        return ThemePreset.all.first { $0.theme.tint == tint }?.theme ?? SpaceTheme(tint: tint)
    }

    private static func unique<Item: Identifiable>(_ items: [Item]) -> [Item] {
        var ids: Set<Item.ID> = []
        return items.filter { ids.insert($0.id).inserted }
    }

    func remote(for browseID: String) -> RemoteMacSpace? {
        guard let index = browse.firstIndex(where: { $0.id == browseID }) else { return nil }
        return spaces[index]
    }

    /// Before qualified Space IDs, each Mac's remembered selection already had an account and host.
    /// A phone ID always keeps its local meaning.
    func resolve(_ id: String, local: [LinkSpace]) -> String? {
        if local.contains(where: { $0.id == id }) || browse.contains(where: { $0.id == id }) { return id }
        return spaces.contains(where: { $0.id == id }) ? owner.id(for: id) : nil
    }
}

extension LocalState {
    /// Devices used to save Mac Space IDs verbatim. Only re-key data whose owner is known. A collision with a
    /// local Space belongs to the device. Other ambiguous IDs remain recoverable locally with their original IDs.
    mutating func migrateMacSpaces(_ owners: [String: MacSpaceOwner]) -> Bool {
        let local = Set((spaces + (macSnapshot?.spaces ?? [])).map(\.id))
        func scoped(_ id: String) -> String? {
            guard !local.contains(id), !MacSpaceOwner.isScoped(id) else { return nil }
            return owners[id]?.id(for: id)
        }
        var changed = false
        for index in tabs.indices {
            if let id = scoped(tabs[index].spaceID) {
                tabs[index].spaceID = id
                changed = true
            }
        }
        for index in pins.indices {
            if let id = scoped(pins[index].spaceID) {
                pins[index].spaceID = id
                changed = true
            }
        }
        for (key, theme) in themeOverrides {
            if let id = scoped(key), themeOverrides[id] == nil {
                themeOverrides[id] = theme
                changed = true
            }
        }
        return changed
    }
}
