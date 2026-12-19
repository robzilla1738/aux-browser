import AuxCore
import AuxRemote
import SwiftUI
import UIKit
import WidgetKit

/// Aux outside the app: the Needs you and Working widgets, the Home Screen quick actions and Siri's project phrases,
/// kept to the Mac chats and projects the app last saw, and the links they open.
struct SystemSurfaces: ViewModifier {
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        content
            .onChange(of: model.macChatsSnapshot, initial: true) { _, snapshot in
                model.publish(snapshot)
            }
            .onChange(of: model.homeShortcuts(), initial: true) { _, actions in
                UIApplication.shared.shortcutItems = actions.compactMap { $0.item }
            }
            // Siri offers "New Aux chat in <project>" for the projects it knows.
            .onChange(of: model.remote.projects.map { "\($0.id)|\($0.name)" }) { AuxShortcuts.refreshShortcuts() }
    }
}

@MainActor
extension AppModel {
    /// Opens a Mac's chat or project from a widget, Live Activity, quick action or Shortcut.
    func openMacLink(_ link: MacLink) {
        switch link {
        case .chat(let host, let id):
            Task { await remote.openChat(id, host: host) }
        case .project(let host, let id):
            openProject(id, host: host)
        }
    }

    /// Every connected Mac's chats that need you or are working, as the inbox shelves them; nil signed out or on the
    /// sample Mac, whose chats aren't the person's.
    var macChatsSnapshot: MacChatsSnapshot? {
        guard showsAccountOnSurfaces else { return nil }
        let shelves = InboxShelves(remote.inboxRows(allMacs: true), needsYou: remote.inboxNeedsYouIDs)
        func chat(_ row: InboxRow) -> MacChatsSnapshot.Chat {
            let status = InboxStatus(row.session)
            return .init(host: row.host.id, hostName: row.host.name, id: row.session.id, title: row.session.displayTitle,
                         status: status?.label ?? "Needs you", since: status?.since, provider: row.session.model?.provider)
        }
        let macs = Set(remote.hosts.filter { $0.state == .online }.map(\.id))
        return MacChatsSnapshot(needsYou: shelves.needsYou.prefix(MacChatsSnapshot.limit).map(chat),
                                working: shelves.working.prefix(MacChatsSnapshot.limit).map(chat),
                                showsMac: macs.count > 1, updatedAt: .now)
    }

    /// Whether the widgets and quick actions show this account's chats: signed in, and not the sample Mac (whose
    /// chats a debug build shows there with `-AuxSystemSurfacesDemo YES`, to look at them).
    private var showsAccountOnSurfaces: Bool {
        #if DEBUG
        if remote.isDemo, UserDefaults.standard.bool(forKey: "AuxSystemSurfacesDemo") { return true }
        #endif
        return remote.user != nil && !remote.isDemo
    }

    /// Writes what the widgets show and has them redrawn, when the chats in them changed.
    func publish(_ snapshot: MacChatsSnapshot?) {
        let saved = MacChatsStore.load()
        if let snapshot {
            guard saved != snapshot else { return }
            MacChatsStore.save(snapshot)
        } else {
            // Signed out, the widgets keep nothing of the account; the sample Mac leaves them as they were.
            guard remote.user == nil, saved != nil else { return }
            MacChatsStore.clear()
        }
        WidgetCenter.shared.reloadTimelines(ofKind: MacChatsSnapshot.needsYouKind)
        WidgetCenter.shared.reloadTimelines(ofKind: MacChatsSnapshot.workingKind)
    }

    /// The Mac chats a quick action opens: the three most recently active, on any connected Mac.
    var homeShortcutChats: [HomeShortcut.Chat] {
        guard showsAccountOnSurfaces else { return [] }
        return remote.inboxRows(allMacs: true)
            .filter { !$0.session.ephemeral && !$0.session.isSettledLifecycle }
            .sorted { $0.session.lastActivity > $1.session.lastActivity }
            .prefix(HomeShortcut.recentCount)
            .map { HomeShortcut.Chat(host: $0.host.id, id: $0.session.id, title: $0.session.displayTitle) }
    }

    func homeShortcuts(forSettings: Bool = false) -> [HomeShortcut.Action] {
        HomeShortcut.actions(spaces: menuSpaces, activeID: activeSpace.id, recent: homeShortcutChats,
                             order: settings.homeShortcutOrder, forSettings: forSettings)
    }
}

enum HomeShortcut {
    static let recentCount = 3

    struct Chat: Equatable {
        var host: String
        var id: String
        var title: String
    }

    struct Action: Equatable, Identifiable {
        let id: String
        let title: String
        let icon: String
        let url: URL?

        var item: UIApplicationShortcutItem? {
            guard let url else { return nil }
            return UIApplicationShortcutItem(type: "aux." + id, localizedTitle: title, localizedSubtitle: nil,
                                             icon: UIApplicationShortcutIcon(systemImageName: icon),
                                             userInfo: [urlKey: url.absoluteString as NSString])
        }
    }

    private static let urlKey = "url"

    /// UIKit decides how many actions fit. Offer all of them. For more than two Spaces, start with the current
    /// Space and a way to choose any other, keeping Private and Ask within reach. Explicit ordering takes priority.
    static func actions(spaces: [LinkSpace], activeID: String, recent: [Chat], order: [String],
                        forSettings: Bool = false) -> [Action] {
        var tabs = spaces.map { space in
            Action(id: "tab.space." + space.id, title: "New “\(space.name)” Tab", icon: "plus.square.on.square",
                   url: AuxDeepLink.make("new-tab", ["space": space.id]))
        }
        var actions = [Action]()
        if tabs.count > 2 {
            let index = spaces.firstIndex { $0.id == activeID } ?? 0
            actions.append(tabs.remove(at: index))
            actions.append(Action(id: "tab.choose", title: "New Tab in Space…", icon: "square.stack.3d.up",
                                  url: AuxDeepLink.make("new-tab", ["choose": "1"])))
        } else if tabs.isEmpty {
            actions.append(Action(id: "tab.new", title: "New Tab", icon: "plus.square.on.square", url: AuxDeepLink.make("new-tab")))
        } else {
            actions = tabs
            tabs = []
        }
        actions.append(Action(id: "tab.private", title: "New Private Tab", icon: "eye.slash",
                              url: AuxDeepLink.make("new-tab", ["private": "1"])))
        actions.append(Action(id: "chat.new", title: "Ask Aux", icon: "square.and.pencil", url: AuxDeepLink.make("chat")))
        actions += tabs
        // Keep movable slots for recent chats even while the Mac is away. Only actual chats reach UIKit.
        for slot in 0..<recentCount {
            let chat = recent.indices.contains(slot) ? recent[slot] : nil
            let url = chat.flatMap { AuxDeepLink.macChat(host: $0.host, chat: $0.id) }
            guard forSettings || url != nil else { continue }
            let title = forSettings ? "Recent Mac Chat \(slot + 1)" : chat?.title ?? "Recent Mac Chat"
            actions.append(Action(id: "chat.recent.\(slot)", title: title, icon: "bubble.left", url: url))
        }
        let ranks = Dictionary(order.enumerated().map { ($0.element, $0.offset) }, uniquingKeysWith: min)
        return actions.sorted { ranks[$0.id, default: .max] < ranks[$1.id, default: .max] }
    }

    /// Opens what a quick action names; false for one Aux doesn't know.
    @MainActor
    @discardableResult
    static func perform(_ item: UIApplicationShortcutItem) -> Bool {
        guard let link = item.userInfo?[urlKey] as? String, let url = URL(string: link) else { return false }
        AuxIntentRouter.go(url)
        return true
    }
}

/// Hears quick actions: chosen while Aux runs, or the one that launched it.
final class HomeShortcutSceneDelegate: NSObject, UIWindowSceneDelegate {
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let item = connectionOptions.shortcutItem else { return }
        // The app's URL handler is in place before its first scene connects (AuxApp.init).
        Task { @MainActor in HomeShortcut.perform(item) }
    }

    func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem) async -> Bool {
        await HomeShortcut.perform(shortcutItem)
    }
}

extension AppDelegate {
    func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
        if connectingSceneSession.role == .windowApplication { configuration.delegateClass = HomeShortcutSceneDelegate.self }
        return configuration
    }
}

#if DEBUG
/// The widgets as the Home Screen and Lock Screen draw them, for looking at them in light and dark
/// (`-AuxSystemSurfacesDemo YES`).
struct SystemSurfacesDemo: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let snapshot = MacChatsSnapshot.sample()
        let empty = MacChatsSnapshot(needsYou: [], working: [], showsMac: false, updatedAt: .now)
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack(spacing: 16) {
                    home(.needsYou, snapshot, width: 170, height: 170, family: .systemSmall)
                    home(.working, snapshot, width: 170, height: 170, family: .systemSmall)
                }
                home(.needsYou, snapshot, width: 356, height: 168, family: .systemMedium)
                home(.working, snapshot, width: 356, height: 168, family: .systemMedium)
                HStack(spacing: 16) {
                    home(.needsYou, empty, width: 170, height: 170, family: .systemSmall)
                    lockScreen(snapshot)
                }
            }
            .padding(20)
            .frame(maxWidth: .infinity)
        }
        .background { SpaceBackdrop(palette: model.palette).ignoresSafeArea() }
        .preferredColorScheme(model.palette.colorScheme)
    }

    private func home(_ list: MacChatsWidgetView.List, _ snapshot: MacChatsSnapshot, width: CGFloat, height: CGFloat,
                      family: WidgetFamily) -> some View {
        MacChatsWidgetView(list: list, snapshot: snapshot, family: family)
            .padding(16)
            .frame(width: width, height: height)
            .background { SubscriptionQuotaWidgetSurface() }
            .clipShape(.rect(cornerRadius: 24, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).stroke(model.palette.border, lineWidth: 0.75))
            .shadow(color: .black.opacity(model.palette.isDark ? 0.45 : 0.1), radius: 14, y: 6)
    }

    /// The Lock Screen's accessories, in its white on a dark wallpaper.
    private func lockScreen(_ snapshot: MacChatsSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            MacChatsWidgetView(list: .needsYou, snapshot: snapshot, family: .accessoryRectangular).frame(width: 158, height: 66)
            HStack(spacing: 10) {
                MacChatsWidgetView(list: .needsYou, snapshot: snapshot, family: .accessoryCircular).frame(width: 64, height: 64)
            }
        }
        .foregroundStyle(.white)
        .environment(\.colorScheme, .dark)
        .padding(6)
        .frame(width: 170, height: 170)
        .background(LinearGradient(colors: [Color(white: 0.16), Color(white: 0.06)], startPoint: .top, endPoint: .bottom),
                    in: .rect(cornerRadius: 24, style: .continuous))
    }
}
#endif
