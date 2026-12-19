import AppIntents
import AuxCore
import SwiftUI

@main
struct AuxApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase

    init() {
        SpeedMarks.launched()
        let store = StateStore(preload: true)
        UserDefaults.standard.register(defaults: [Haptics.enabledKey: true])
        Task { await ContentBlocker.shared.prepare() }
        let model = AppModel(store: store)
        SpeedMarks.modelled()
        _model = State(initialValue: model)
        AppDependencyManager.shared.add(dependency: model)
        AuxIntentRouter.handler = { model.handle($0) }
        PrivacyCurtain.install { model.showsPrivateLook }
        // Before the first frame: the Mac's chats as last seen come off disk for the launch screen to hand over to, and
        // the connection to the Mac starts.
        Task { await model.remote.start() }
    }

    var body: some Scene {
        WindowGroup {
            let detachedActivities = scenePhase == .active ? model.detachedLiveActivities : []
            RootView()
                .modifier(SystemSurfaces())
                .environment(model)
                .onOpenURL { model.handle($0, from: .outside) }
                .task {
                    Haptics.prepare()
                    await ContentBlocker.shared.prepare()
                    if model.isPaired { model.link.connect() }
                    if scenePhase == .active { model.importShared() }
                    AuxShortcuts.refreshShortcuts()
                    DemoLaunch.apply(to: model)
                    await model.extensions.load()
                    await model.routines.catchUp()
                }
                .onChange(of: scenePhase, initial: true) { _, phase in
                    switch phase {
                    case .active:
                        model.reloadStateIfNeeded()
                        model.remote.setForeground(true)
                        model.agent.wakeRemoteIfReconnecting()
                    case .background:
                        model.remote.setForeground(false)
                    case .inactive:
                        model.remote.noteSceneInactive()
                    @unknown default:
                        break
                    }
                }
                .onChange(of: scenePhase) { _, phase in
                    switch phase {
                    case .active:
                        model.refreshSystemAppearance()
                        Haptics.prepare()
                        if model.isPaired { model.link.connect() }
                        model.importShared()
                        Task {
                            await Notifier.shared.refreshStatus()
                            // Asks iOS for the push token again, which also picks up a registration that failed earlier.
                            await model.remote.enableAlerts(ask: false)
                            await model.routines.catchUp()
                        }
                    case .background:
                        model.saveBeforeBackgrounding()
                        model.remote.suspendCatalog()
                        model.link.disconnect()
                        model.remote.enterBackground()
                    default:
                        break
                    }
                }
                .onChange(of: model.liveActivityInput(foreground: scenePhase == .active), initial: true) { _, input in
                    model.agentLiveActivities.submit(input)
                }
                .task(id: detachedActivities) {
                    await model.remote.refreshActivitySessions(detachedActivities)
                }
                .task(id: scenePhase == .active && model.settings.liveActivities) {
                    guard scenePhase == .active, model.settings.liveActivities else { return }
                    while !Task.isCancelled {
                        try? await Task.sleep(for: .seconds(30))
                        guard !Task.isCancelled else { return }
                        await model.remote.refreshActivitySessions(model.detachedLiveActivities)
                        model.agentLiveActivities.submit(model.liveActivityInput(foreground: true))
                    }
                }
                // Keeps the Mac's chats current while Aux is on screen; stops when it isn't.
                .task(id: scenePhase == .active) {
                    guard scenePhase == .active else { return }
                    #if DEBUG && targetEnvironment(simulator)
                    if let fixture = MacChatTimingFixture.active, let invitation = fixture.invitation {
                        await fixture.pair(invitation, client: model.remote.client)
                        return
                    }
                    #endif
                    await model.remote.keepFresh()
                }
                // The Mac's swarms, read whenever the Mac or its readiness changes, so Swarms appears once there is one.
                // Until then, a chat that starts working (a `/swarm` run on the Mac, say) is the cue to look again.
                .task(id: swarmListKey) {
                    guard scenePhase == .active, model.remote.isDemo || (model.remote.isReady && model.remote.features.contains(.swarm)) else { return }
                    await model.swarm.refreshList()
                }
                .onChange(of: model.link.snapshot) { model.syncFromLink() }
                .onChange(of: model.spaces.map { "\($0.id)|\($0.name)|\($0.icon ?? "")" }) { AuxShortcuts.refreshShortcuts() }
                .onChange(of: model.routineList.map { "\($0.id.uuidString)|\($0.name)|\($0.kind.rawValue)" }) { AuxShortcuts.refreshShortcuts() }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
                    model.reloadStateIfNeeded(foreground: scenePhase == .active)
                }
        }
        .commands { AuxCommands(model: model) }
        .backgroundTask(.appRefresh(RoutineRunner.refreshID)) {
            await model.routines.backgroundRefresh()
        }
    }

    private var swarmListKey: String {
        let remote = model.remote
        let cue = model.swarm.hasSwarms ? "" : remote.working.map(\.id).sorted().joined(separator: ",")
        return "\(scenePhase == .active)/\(remote.host?.id ?? "")/\(remote.isReady)/\(remote.isDemo)/\(remote.features.contains(.swarm))/\(cue)"
    }
}

/// The push token, which only an app delegate is told.
final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Notifier.shared.app?.remote.didRegister(pushToken: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {}
}
