import AuxCore
import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @Namespace private var zoom
    /// The active Space with the mark traced in, faded once it lands.
    @State private var splash = true
    @State private var toastFloor: CGFloat?

    var body: some View {
        @Bindable var model = model
        let savedTheme = model.stateRecovery == nil ? nil : SharedInbox.theme()
        let theme = savedTheme ?? model.theme(for: model.activeSpace)
        // Use live environment colorScheme only when the active Space follows the system and Onboarding isn't forcing dark.
        let systemDark = (model.hasCompletedOnboarding && theme.mode == .auto) ? (colorScheme == .dark) : model.systemIsDark
        let palette = model.showsPrivateLook ? .privateBrowsing : AuxPalette(theme: theme, systemIsDark: systemDark)

        let screen = stage(palette)
            .usesFullWidth(inSheet: false)
            .onChange(of: model.outsideLink?.id) { model.showNextConfirmation() }
            .alert(
                "Run This Link?",
                isPresented: Binding(
                    get: { model.presentedTabID == nil && model.outsideLink != nil },
                    set: { if !$0, model.presentedTabID == nil { model.outsideLink = nil } }
                ),
                presenting: model.outsideLink
            ) { link in
                Button("Run") { model.handle(link.url, from: .confirmed) }
                Button("Just Fill It In") { model.handle(link.url, from: .fillIn) }
                Button("Cancel", role: .cancel) {}
            } message: { link in
                Text("Another app or a web page opened Aux to do this:\n\(link.action)")
            }
            // Track the OS appearance independently so fixed-mode Spaces and Onboarding never stale-out `systemIsDark`.
            .background {
                SystemAppearanceObserver { dark in
                    if model.systemIsDark != dark {
                        model.systemIsDark = dark
                    }
                }
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            }
            // A toast drops in over the screen, so beside the sidebar's column it centers on what's left.
            .onPreferenceChange(ToastFloor.self) { toastFloor = $0 }
            .overlayPreferenceValue(ScreenInset.self) { inset in
                ToastHost(floor: toastFloor).padding(.leading, inset)
            }
            .environment(\.palette, palette)
            .tint(palette.ink)
            .preferredColorScheme(model.hasCompletedOnboarding ? palette.preferredScheme : .dark)

        screen
            .onChange(of: colorScheme, initial: true) {
                // Only an Auto Space outside Onboarding leaves the window to the system.
                guard model.hasCompletedOnboarding, palette.followsSystem, model.systemIsDark != (colorScheme == .dark) else { return }
                model.systemIsDark = colorScheme == .dark
            }
            .onChange(of: palette.followsSystem) { _, follows in
                guard follows else { return }
                model.refreshSystemAppearance(animated: true)
            }
            .onChange(of: model.sheet) { old, new in
                if case .agent = old, new == nil { model.chatDidDismiss() }
            }
            .onChange(of: model.remote.spaceOwner) {
                if model.macWidgets.owner != model.remote.spaceOwner { model.macWidgets.clear() }
            }
            .onChange(of: model.darkPagesByDefault) { model.refreshPageAppearance() }
            .animation(Motion.glide, value: model.hasCompletedOnboarding)
            .fullScreenCover(isPresented: browsingBinding, onDismiss: { model.browserDidDismiss() }) {
                BrowserScreen()
                    .usesFullWidth(inSheet: false)
                    .environment(model)
                    .environment(\.palette, palette)
                    .navigationTransition(.zoom(sourceID: model.lastPresentedTabID ?? UUID(), in: zoom))
            }
            .modifier(SheetHost(isActive: model.presentedTabID == nil))
    }

    private func stage(_ palette: AuxPalette) -> some View {
        ZStack {
            SpaceBackdrop(palette: palette, lit: true)
                .onAppear(perform: SpeedMarks.frame)

            if model.stateRecovery == .unlocking {
                IdleMark()
            } else if model.stateRecovery == .unavailable {
                ContentUnavailableView {
                    Label("Couldn’t Open Your Spaces", systemImage: "square.stack.3d.up")
                } description: {
                    Text("Try again, or use Aux until you quit. Changes to Spaces and tabs won’t be saved in a temporary session.")
                } actions: {
                    Button("Try Again") { model.reloadStateIfNeeded() }
                        .buttonStyle(.borderedProminent)
                    Button("Continue Without Saving") { model.continueWithoutSaving() }
                }
            } else if model.hasCompletedOnboarding {
                Workspace(zoom: zoom)
                    .accessibilityHidden(model.presentedTabID != nil || model.search != nil || model.sheet != nil)
                    .transition(.opacity)
            } else {
                OnboardingView()
                    .motionTransition(.opacity.combined(with: .scale(scale: 1.04)))
            }

            if model.hasCompletedOnboarding, model.presentedTabID == nil, let request = model.search {
                SearchOverlay(request: request)
                    .id(request.id)
                    .accessibilityHidden(model.sheet != nil)
                    .zIndex(2)
                    .transition(.opacity)
            }

            #if DEBUG
            if UserDefaults.standard.bool(forKey: "AuxLiveActivityCardDemo") {
                liveActivityCardDemo.zIndex(3)
            } else if UserDefaults.standard.bool(forKey: "AuxQuotaWidgetDemo") {
                quotaWidgetDemo.zIndex(3)
            } else if UserDefaults.standard.bool(forKey: "AuxWidgetsDemo") {
                SystemSurfacesDemo().zIndex(3)
            }
            #endif

            if splash {
                SplashView(tracesMark: model.hasCompletedOnboarding, ready: model.remote.launchReady) {
                    withAnimation(.easeOut(duration: 0.2)) { splash = false }
                }
                .zIndex(4)
                .transition(.opacity)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            }
        }
    }

    #if DEBUG
    private var quotaWidgetDemo: some View {
        let live = SubscriptionQuotaSnapshot.sample(hostOnline: true)
        let offline = SubscriptionQuotaSnapshot.sample(hostOnline: false)
        return ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Text("Home Screen Quota Widgets")
                    .font(AuxFont.title)
                    .foregroundStyle(model.palette.ink)

                HStack(spacing: 16) {
                    widgetPreviewCard(width: 170, height: 170) {
                        SubscriptionQuotaWidgetView(snapshot: live, layout: .small)
                    }
                    widgetPreviewCard(width: 170, height: 170) {
                        SubscriptionQuotaWidgetView(snapshot: offline, layout: .small)
                    }
                }

                widgetPreviewCard(width: 356, height: 168) {
                    SubscriptionQuotaWidgetView(snapshot: live, layout: .medium)
                }

                widgetPreviewCard(width: 356, height: 168) {
                    SubscriptionQuotaWidgetView(snapshot: offline, layout: .medium)
                }
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .background { SpaceBackdrop(palette: model.palette).ignoresSafeArea() }
        .preferredColorScheme(model.palette.colorScheme)
    }

    private func widgetPreviewCard<Content: View>(width: CGFloat, height: CGFloat, @ViewBuilder content: () -> Content) -> some View {
        content()
            .padding(14)
            .frame(width: width, height: height)
            .background { SubscriptionQuotaWidgetSurface() }
            .clipShape(.rect(cornerRadius: 24, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).stroke(model.palette.border, lineWidth: 0.75))
            .shadow(color: .black.opacity(model.palette.isDark ? 0.45 : 0.10), radius: 14, y: 6)
    }

    private var liveActivityCardDemo: some View {
        VStack(alignment: .leading, spacing: 16) {
            let attributes = AgentRunActivity(receipt: UUID(), chatTitle: "Review the checkout flow",
                                              source: .mac, startedAt: .now - 125, provider: "claude-code")
            Text("Live Activity Preview")
                .font(AuxFont.row)
            ForEach([AgentRunActivity.Phase.working, .waiting, .finished, .stale], id: \.self) { phase in
                let state = AgentRunActivity.ContentState(phase: phase)
                AgentLiveActivityStatus(state: state, isStale: false, title: attributes.visibleTitle(for: state, isStale: false),
                                        source: attributes.source, startedAt: attributes.elapsedStart(for: state, isStale: false),
                                        provider: attributes.provider)
                    .clipShape(.rect(cornerRadius: 24, style: .continuous))
            }
        }
        .padding(24)
        .frame(maxWidth: 430)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background { SpaceBackdrop(palette: model.palette).ignoresSafeArea() }
    }
    #endif

    private var browsingBinding: Binding<Bool> {
        Binding(
            get: { model.presentedTabID != nil },
            set: { if !$0 { model.hideBrowser() } }
        )
    }
}

/// Presents the app's sheets from whichever screen is on top.
struct SheetHost: ViewModifier {
    var isActive: Bool
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        // Read from the model: this modifier can sit outside the view that sets the palette environment.
        let palette = model.palette
        return content.sheet(item: binding) { route in
            Group {
                switch route {
                case .agent(let chatID, let prompt):
                    AgentSheet(initialChatID: chatID, initialPrompt: prompt)
                case .summary(let tabID):
                    SummarySheet(tabID: tabID)
                case .reader(let tabID):
                    ReaderView(tabID: tabID)
                case .macTabs:
                    MacTabsSheet()
                case .playbooks:
                    RemotePlaybooksSheet()
                case .swarm(let swarmID):
                    SwarmsSheet(focus: swarmID)
                case .macLink:
                    // Aux Link only reaches the developer server in tools/; the shipped Mac speaks Remote Control.
                    MacPanel()
                case .settings:
                    SettingsView()
                case .modelUsage:
                    NavigationStack {
                        ModelUsageView()
                            .toolbar {
                                ToolbarItem(placement: .topBarTrailing) {
                                    Button("Done") { model.sheet = nil }.fontWeight(.semibold)
                                }
                            }
                    }
                    .sheetChrome()
                case .siteSettings(let host):
                    SiteSettingsSheet(host: host)
                case .pairing:
                    PairingView()
                case .spaceEditor(let id):
                    SpaceEditor(spaceID: id)
                case .newSpace:
                    SpaceEditor(spaceID: nil)
                case .chooseTabSpace:
                    NewTabSpacePicker()
                case .library(let history):
                    LibrarySheet(section: history ? .history : .bookmarks)
                case .widgets:
                    NavigationStack {
                        WidgetGallery()
                            .toolbar {
                                ToolbarItem(placement: .confirmationAction) {
                                    Button("Done") { model.sheet = nil }
                                }
                            }
                    }
                    .presentationSizing(.page)
                    .sheetChrome()
                case .routines(let focus):
                    RoutinesSheet(focus: focus)
                case .extensions:
                    ExtensionsSheet()
                case .extensionPage(let page):
                    ExtensionPageSheet(page: page)
                case .installExtension:
                    if let pending = model.extensions.pending {
                        ExtensionInstallSheet(pending: pending)
                    }
                case .code(let route):
                    CodeRouteView(route: route)
                }
            }
            .environment(model)
            .environment(\.palette, palette)
            .tint(palette.ink)
            .modifier(SheetToggleTint(route: route, tint: palette.controlTintColor))
            .preferredColorScheme(ifForced: route.ownsColorScheme ? nil : palette.colorScheme)
            .usesFullWidth()
        }
    }

    private var binding: Binding<SheetRoute?> {
        Binding(
            get: { isActive ? model.sheet : nil },
            set: { if isActive { model.sheet = $0 } }
        )
    }
}

/// A short confirmation, like "Copied". It drops in under the screen's header rather than over its title, on glass
/// thick enough to read over whatever scrolls behind it. One with Undo sits just above the screen's bottom bar instead,
/// in reach of the thumb and clear of the list's headings, wherever a bar has said where it begins (`ToastFloor`).
struct ToastHost: View {
    /// How far down it sits: under the header on the workspace and in chats, near the top over a page. A header in the
    /// status row is above the safe area, so there it's near the top too.
    var top: CGFloat = 62
    /// Where the screen's bottom bar begins, in global space.
    var floor: CGFloat?
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        GeometryReader { geometry in
            let toast = model.toast
            let low = toast?.undo != nil && floor != nil
            let bottom = floor.map { max(0, geometry.frame(in: .global).maxY - $0) + 10 } ?? 0
            let top = StatusRow(geometry, isPad: Device.isPad) == nil ? top : min(top, 8)
            VStack {
                if let toast, !low { card(toast).padding(.top, top) }
                Spacer().allowsHitTesting(false)
                if let toast, low { card(toast).padding(.bottom, bottom) }
            }
            .frame(maxWidth: .infinity)
        }
        .ignoresSafeArea(.container, edges: .bottom)
    }

    private func card(_ toast: Toast) -> some View {
        HStack(spacing: 8) {
            Image(systemName: toast.symbol)
                .font(.system(size: 13, weight: .semibold))
                .accessibilityHidden(true)
            Text(toast.text)
                .font(AuxFont.row)
                .multilineTextAlignment(.leading)
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)
            if let undo = toast.undo {
                Button("Undo") {
                    Haptics.tick()
                    undo()
                    withAnimation(Motion.snappy) { model.toast = nil }
                }
                .font(AuxFont.row.weight(.semibold))
                .padding(.leading, 6)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
        }
        .foregroundStyle(palette.ink)
        .padding(.horizontal, 16)
        .padding(.vertical, toast.undo == nil ? 10 : 0)
        .glassEffect(.regular.tint(palette.background.opacity(0.78)), in: .rect(cornerRadius: 22, style: .continuous))
        .padding(.horizontal, 16)
        .accessibilityElement(children: toast.undo == nil ? .combine : .contain)
        .allowsHitTesting(toast.undo != nil)
        .motionTransition(.offset(y: toast.undo != nil && floor != nil ? 12 : -12).combined(with: .opacity).combined(with: .scale(scale: 0.92)))
        .id(toast.id)
    }
}

private struct SheetToggleTint: ViewModifier {
    var route: SheetRoute
    var tint: Color

    @ViewBuilder
    func body(content: Content) -> some View {
        switch route {
        case .settings, .siteSettings, .spaceEditor, .newSpace, .extensions, .routines, .widgets:
            content.toggleStyle(AuxSwitchToggleStyle(tint: tint))
        default:
            content
        }
    }
}

/// Watches the window scene's true OS interface style even while `.preferredColorScheme` forces a Space or Onboarding.
struct SystemAppearanceObserver: UIViewRepresentable {
    var onChange: (Bool) -> Void

    func makeUIView(context: Context) -> ObserverView {
        let view = ObserverView()
        view.onChange = onChange
        return view
    }

    func updateUIView(_ view: ObserverView, context: Context) {
        view.onChange = onChange
        view.reportCurrent()
    }

    static func dismantleUIView(_ view: ObserverView, coordinator: ()) {
        view.tearDown()
    }

    final class ObserverView: UIView {
        var onChange: ((Bool) -> Void)?
        private var registration: (any UITraitChangeRegistration)?
        private weak var observedScene: UIWindowScene?
        private var lastReportedDark: Bool?
        private var pendingReport: Task<Void, Never>?

        var isObservingScene: Bool { registration != nil && observedScene != nil }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            attachOrDetach()
            reportCurrent()
        }

        func tearDown() {
            onChange = nil
            detach()
        }

        private func attachOrDetach() {
            guard let scene = window?.windowScene else {
                detach()
                return
            }
            guard scene !== observedScene else { return }
            detach()
            observedScene = scene
            registration = scene.registerForTraitChanges([UITraitUserInterfaceStyle.self]) { [weak self] (scene: UIWindowScene, _) in
                let style = scene.screen.traitCollection.userInterfaceStyle
                guard style != .unspecified else { return }
                self?.scheduleReport(style == .dark)
            }
        }

        private func detach() {
            pendingReport?.cancel()
            pendingReport = nil
            if let registration, let observedScene {
                observedScene.unregisterForTraitChanges(registration)
            }
            registration = nil
            observedScene = nil
            lastReportedDark = nil
        }

        func reportCurrent() {
            guard let style = window?.windowScene?.screen.traitCollection.userInterfaceStyle,
                  style != .unspecified else { return }
            scheduleReport(style == .dark)
        }

        func scheduleReport(_ dark: Bool) {
            guard lastReportedDark != dark else { return }
            lastReportedDark = dark
            pendingReport?.cancel()
            pendingReport = Task { @MainActor [weak self] in
                guard !Task.isCancelled, let self, self.lastReportedDark == dark else { return }
                self.onChange?(dark)
            }
        }
    }
}

extension View {
    /// Sets a color scheme only when there is one. An outer `preferredColorScheme(nil)` would
    /// still override a sheet that sets its own, like the Space editor previewing a dark theme.
    /// Every other sheet takes the Space's scheme, not the one under it: over a light page the
    /// browser is light, and a sheet in the Space's dark ink would lose its text.
    @ViewBuilder
    func preferredColorScheme(ifForced scheme: ColorScheme?) -> some View {
        if let scheme { preferredColorScheme(scheme) } else { self }
    }
}
