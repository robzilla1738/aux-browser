import AuxAI
import AuxCore
import AuxRemote
import AuthenticationServices
import SwiftUI

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var confirmsClearHistory = false
    @State private var showsModelUsage = false
    #if DEBUG
    @State private var showsPlaybooks = false
    @State private var showsUpdates = false
    #endif
    @State private var hasBraveKey = HeadlessReader.braveKey() != nil

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            Form {
                Group {
                    Section {
                        Button {
                            model.go(to: .code)
                        } label: {
                            HStack(spacing: 12) {
                                SettingsGlyph(symbol: "macbook.and.iphone", color: palette.accentColor)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(macTitle)
                                        .font(AuxFont.row)
                                        .foregroundStyle(palette.ink)
                                    Text(macDetail)
                                        .font(AuxFont.meta)
                                        .foregroundStyle(palette.inkTertiary)
                                }
                                Spacer()
                                if model.remote.reachesMacs {
                                    Circle()
                                        .fill(model.remote.isReady ? RemoteTone.attention(palette.isDark) : palette.inkTertiary)
                                        .frame(width: 8, height: 8)
                                } else if model.isPaired {
                                    LinkStatusDot(state: model.link.statusKind)
                                }
                                Image(systemName: "chevron.forward")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(palette.inkTertiary)
                            }
                        }
                    }

                    if model.isPaired || model.remote.reachesMacs {
                        Section {
                            Toggle(isOn: $model.settings.preferMac) {
                                row("Use the Mac's Agent", symbol: "macbook")
                            }
                            if model.isPaired {
                                Toggle(isOn: $model.settings.browseOnMac) {
                                    row("Browse Through Mac", symbol: "globe")
                                }
                            }
                            if model.remote.reachesMacs {
                                Button {
                                    model.sheet = .playbooks
                                } label: {
                                    HStack {
                                        row("Fast Actions", symbol: "bolt.horizontal")
                                        Spacer()
                                        Image(systemName: "chevron.forward")
                                            .font(.system(size: 13, weight: .semibold))
                                            .foregroundStyle(palette.inkTertiary)
                                    }
                                }
                                NavigationLink {
                                    ComputerPlaybooksView()
                                } label: {
                                    row("Computer Use Playbooks", symbol: "play.rectangle.on.rectangle")
                                }
                                NavigationLink {
                                    MacUpdatesView().id([model.remote.account, model.remote.host?.id])
                                } label: {
                                    row("Mac & CLI Updates", symbol: "arrow.triangle.2.circlepath.circle")
                                }
                            }
                        } header: {
                            Text("With \(model.macName)")
                        } footer: {
                            if !model.remote.reachesMacs {
                                Text("Chats and Browse for me use your Mac while it's connected.")
                            } else {
                                Text("New chats run on \(model.macName) while it's online.")
                            }
                        }
                    }
                    Section {
                        Picker(selection: modeBinding) {
                            Text("Auto").tag(SpaceTheme.Mode.auto)
                            Text("Light").tag(SpaceTheme.Mode.light)
                            Text("Dark").tag(SpaceTheme.Mode.dark)
                        } label: {
                            row("Appearance", symbol: "circle.lefthalf.filled")
                        }
                        NavigationLink {
                            ThemeSettingsView()
                        } label: {
                            row("Theme", symbol: "paintpalette.fill", detail: ThemePreset.matching(model.theme(for: model.activeSpace))?.name ?? "Custom")
                        }
                    } header: {
                        Text("Look")
                    } footer: {
                        if model.activeSpaceIsMac { Text("For this \(Device.kind); \(model.macName) keeps its own.") }
                    }

                    Section {
                        NavigationLink {
                            AISettingsView()
                        } label: {
                            row("AI Models", symbol: "cpu", detail: modelSummary)
                        }
                        if model.remote.features.contains(.modelUsageReport) {
                            Button {
                                showsModelUsage = true
                            } label: {
                                HStack {
                                    row("Model Usage", symbol: "chart.bar.xaxis")
                                    Spacer(minLength: 0)
                                    Image(systemName: "chevron.forward")
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(palette.inkTertiary)
                                }
                                .foregroundStyle(palette.ink)
                            }
                        }
                        NavigationLink {
                            AgentSettingsView()
                        } label: {
                            row("Your Agent", symbol: "person.crop.circle", detail: model.agentIdentity.look.title)
                        }
                        NavigationLink {
                            SkillsView()
                        } label: {
                            row("Skills", symbol: "book.closed.fill", detail: "\(model.settings.skills.filter(\.isEnabled).count) active")
                        }
                        NavigationLink {
                            ChatCustomizationView()
                        } label: {
                            row("Reply Instructions", symbol: "text.bubble.fill")
                        }
                        NavigationLink {
                            MessageDetailSettings()
                        } label: {
                            row("Message Details", symbol: "ellipsis.bubble")
                        }
                        Picker(selection: $model.settings.researchDepth) {
                            ForEach(ResearchDepth.allCases) { Text($0.title).tag($0) }
                        } label: {
                            row("Research", symbol: "magnifyingglass.circle.fill")
                        }
                        NavigationLink {
                            BraveSearchKeyView { hasBraveKey = HeadlessReader.braveKey() != nil }
                        } label: {
                            row("Brave Search", symbol: "safari", detail: hasBraveKey ? "Key added" : "Optional")
                        }
                        Picker(selection: $model.settings.agentConfirm) {
                            Text("Final Steps").tag(AgentConfirm.finalSteps)
                            Text("Every Action").tag(AgentConfirm.everything)
                            Text("Never").tag(AgentConfirm.never)
                        } label: {
                            row("Ask Before", symbol: "hand.raised")
                        }
                        NavigationLink {
                            TrustedSitesView()
                        } label: {
                            row("Trusted Sites", symbol: "checkmark.shield", detail: model.settings.trustedAgentHosts.isEmpty ? "None" : "\(model.settings.trustedAgentHosts.count)")
                        }
                        Toggle(isOn: $model.settings.confirmOutsideLinks) {
                            row("Confirm Links From Other Apps", symbol: "link")
                        }
                        NavigationLink {
                            PasswordsInfoView()
                        } label: {
                            row("Passwords", symbol: "key.fill")
                        }
                    } header: {
                        Text("Intelligence")
                    } footer: {
                        Text(confirmFooter)
                    }

                    Section("Experiments") {
                        NavigationLink {
                            MacWidgetSettings()
                        } label: {
                            row("Widgets", symbol: "rectangle.3.group", detail: model.macName)
                        }
                    }

                    Section {
                        Toggle(isOn: $model.settings.autoChatTitles) {
                            row("Name Chats with AI", symbol: "text.bubble")
                        }
                        Toggle(isOn: $model.settings.autoDownloadNames) {
                            row("Name Downloads with AI", symbol: "arrow.down.document")
                        }
                    } header: {
                        Text("Naming")
                    } footer: {
                        Text("Your selected AI model can name new chats from their first message and generic downloads from their file details and page title. These settings apply to this device. For chats that run on your Mac, use Settings › Agent on your Mac.")
                    }

                    Section {
                        Button {
                            model.sheet = .routines(focus: nil)
                        } label: {
                            HStack {
                                row("Routines", symbol: "clock.badge.checkmark", detail: routinesSummary)
                                Image(systemName: "chevron.forward")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(palette.inkTertiary)
                            }
                            .foregroundStyle(palette.ink)
                        }
                        NavigationLink {
                            ExtensionsList()
                        } label: {
                            row("Extensions", symbol: "puzzlepiece.extension.fill", detail: extensionsSummary)
                        }
                        NavigationLink {
                            HomeShortcutSettings()
                        } label: {
                            row("Home Screen Quick Actions", symbol: "hand.tap")
                        }
                        NavigationLink {
                            notificationSettings
                        } label: {
                            row("Notifications", symbol: "bell.badge.fill", detail: notificationsSummary)
                                .foregroundStyle(palette.ink)
                        }
                        Toggle(isOn: $model.settings.liveActivities) { row("Live Activities", symbol: "waveform") }
                        if model.settings.liveActivities {
                            Toggle(isOn: $model.settings.liveActivityChatTitles) { row("Show Chat Titles", symbol: "text.bubble") }
                        }
                    } footer: {
                        if model.settings.liveActivities {
                            Text("Shows an active chat’s status on the Lock Screen and Dynamic Island. Titles are hidden unless you turn them on.")
                        }
                    }

                    Section {
                        Picker(selection: $model.settings.searchEngine) {
                            ForEach(SearchEngine.allCases) { Text($0.title).tag($0) }
                        } label: {
                            row("Search Engine", symbol: "magnifyingglass")
                        }
                        Picker(selection: $model.settings.darkPages) {
                            ForEach(DarkPages.allCases) { Text($0.title).tag($0) }
                        } label: {
                            row("Dark Pages", symbol: "moon.fill")
                        }
                        Toggle(isOn: $model.settings.blockAds) { row("Block Ads", symbol: "nosign") }
                        Toggle(isOn: $model.settings.blockTrackers) { row("Block Trackers", symbol: "eye.slash.fill") }
                        Toggle(isOn: $model.settings.blockCookieBanners) { row("Block Cookie Banners", symbol: "list.bullet.rectangle.fill") }
                    } header: {
                        Text("Browsing")
                    }

                    Section {
                        Picker(selection: $model.settings.runAnnouncements) {
                            ForEach(RunAnnouncementMode.allCases) { Text($0.title).tag($0) }
                        } label: {
                            row("VoiceOver Updates", symbol: "speaker.wave.2")
                        }
                    } header: {
                        Text("Accessibility")
                    } footer: {
                        Text("Approvals and questions are announced in every mode.")
                    }

                    Section("Gestures") {
                        Toggle(isOn: $model.settings.pinchToSummarize) { row("Pinch to Summarize", symbol: "arrow.down.right.and.arrow.up.left") }
                        Toggle(isOn: $model.settings.collapseBottomBar) { row("Collapse Bottom Bar", symbol: "rectangle.bottomhalf.inset.filled") }
                        Toggle(isOn: $model.settings.haptics) { row("Haptics", symbol: "waveform") }
                    }

                    Section("Privacy") {
                        Button(role: .destructive) {
                            Haptics.warning()
                            confirmsClearHistory = true
                        } label: {
                            row("Clear History", symbol: "clock.arrow.circlepath")
                        }
                        .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                    }

                    Section("About") {
                        Button { model.replayOnboarding() } label: { row("Show Onboarding", symbol: "hand.wave.fill") }
                            .foregroundStyle(palette.ink)
                        Group {
                            Link(destination: Self.privacyURL) { row("Privacy Policy", symbol: "hand.raised.fill") }
                            Link(destination: Self.termsURL) { row("Terms of Use", symbol: "doc.text.fill") }
                            Link(destination: Self.supportURL) { row("Help and Support", symbol: "questionmark.circle.fill") }
                        }
                        .foregroundStyle(palette.ink)
                    }

                    Section {
                        VStack(spacing: 10) {
                            ArchMark()
                                .fill(palette.ink.opacity(0.85))
                                .frame(width: 36, height: 36)
                            Text("Aux for \(Device.kind) \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")")
                                .font(AuxFont.meta)
                                .foregroundStyle(palette.inkTertiary)
                            Text("Set in Geist (SIL Open Font License).")
                                .font(AuxFont.label)
                                .foregroundStyle(palette.inkTertiary)
                        }
                        .frame(maxWidth: .infinity)
                        .listRowBackground(Color.clear)
                    }
                }
                .themedRows()
            }
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette) }
            .navigationTitle("Settings")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }.fontWeight(.semibold)
                }
            }
            .onChange(of: model.settings) { Haptics.tick() }
            .navigationDestination(isPresented: $showsModelUsage) { ModelUsageView() }
            .onAppear { hasBraveKey = HeadlessReader.braveKey() != nil }
            .task { await model.notifier.refreshStatus() }
            #if DEBUG
            .navigationDestination(isPresented: $showsPlaybooks) { ComputerPlaybooksView() }
            .navigationDestination(isPresented: $showsUpdates) { MacUpdatesView() }
            .task {
                guard model.remote.isDemo else { return }
                let mode = UserDefaults.standard.string(forKey: "AuxRemoteDemo")
                guard mode == "model-usage" || mode == "playbooks" || mode == "updates" else { return }
                try? await Task.sleep(for: .milliseconds(400))
                if !Task.isCancelled {
                    if mode == "model-usage" { showsModelUsage = true }
                    if mode == "playbooks" { showsPlaybooks = true }
                    if mode == "updates" { showsUpdates = true }
                }
            }
            #endif
            .alert("Clear all browsing history?", isPresented: $confirmsClearHistory) {
                Button("Cancel", role: .cancel) {}
                Button("Clear History", role: .destructive) {
                    model.clearHistory()
                    model.showToast("trash", "History cleared")
                }
            } message: {
                Text("Open tabs, bookmarks and website sign-ins stay.")
            }
        }
        .presentationCornerRadius(34)
        .tint(palette.ink)
        .toggleStyle(AuxSwitchToggleStyle(tint: palette.controlTintColor))
    }

    static let privacyURL = URL(string: "https://withaux.com/policy/privacy")!
    static let termsURL = URL(string: "https://withaux.com/policy/terms")!
    static let supportURL = URL(string: "https://withaux.com/community")!

    private var confirmFooter: String {
        switch model.settings.agentConfirm {
        case .finalSteps: return "Aux asks before orders, payments, sending or deleting."
        case .everything: return "Aux asks before every step on a site."
        case .never: return "Aux never asks, even for orders and payments."
        }
    }

    private var routinesSummary: String {
        let macCount = model.remote.reachesMacs ? model.remote.macRoutines.count : model.routines.macRoutines.count
        let count = model.routineList.count + macCount
        return count == 0 ? "Set up" : "\(count)"
    }

    private var extensionsSummary: String {
        let count = model.extensions.records.filter(\.isEnabled).count
        return count == 0 ? "None" : "\(count) on"
    }

    private var notificationsSummary: String {
        switch model.notifier.status {
        case .notDetermined: "Turn On"
        case .denied: "Off"
        default: "On"
        }
    }

    private var notificationSettings: some View {
        let kinds = model.settings.macNotificationKinds
        let hearsResults = kinds.contains(.done) || kinds.contains(.failed)
        return Form {
            Group {
                Section {
                    notificationToggle("Approvals", kind: .approval)
                    notificationToggle("Questions", kind: .question)
                    notificationToggle("Final Confirmations", kind: .confirmation)
                } header: {
                    Text("Needs You")
                } footer: {
                    Text("When a chat on your Mac is waiting for you. They’re time sensitive, so they reach you through a Focus that allows it.")
                }
                Section {
                    notificationToggle("Finished Chats", kind: .done)
                    notificationToggle("Errors", kind: .failed)
                    if hearsResults {
                        Toggle("Routine Results", isOn: notificationPreference(\.routines))
                            .foregroundStyle(palette.ink)
                    }
                } header: {
                    Text("Results")
                } footer: {
                    Text(hearsResults ? "When a chat on your Mac finishes or stops. A routine’s results come only when it’s set to notify on your Mac."
                        : "When a chat on your Mac finishes or stops.")
                }
                if hearsResults {
                    Section {
                        Toggle("Deliver Quietly", isOn: notificationPreference(\.quietResults))
                            .foregroundStyle(palette.ink)
                        Picker("Time Between Alerts", selection: notificationPreference(\.pace)) {
                            ForEach(RemotePushPreferences.Pace.allCases, id: \.self) { Text($0.title).tag($0) }
                        }
                        .foregroundStyle(palette.ink)
                    } header: {
                        Text("Result Delivery")
                    } footer: {
                        Text(deliveryFooter)
                    }
                }
                Section {
                    localNotificationToggle("Needs Your Attention", kind: .needsAttention)
                    localNotificationToggle("Chat and Research Results", kind: .results)
                    localNotificationToggle("Routines", kind: .routines)
                } header: {
                    Text("On This \(Device.kind)")
                } footer: {
                    Text("Chats, research and routines that run on this \(Device.kind).")
                }
                Section {
                    Button(model.notifier.status == .notDetermined ? "Allow Notifications" : "iOS Notification Settings") {
                        Task { await openNotifications() }
                    }
                }
            }
            .themedRows()
        }
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .navigationTitle("Notifications")
        .animation(Motion.snappy, value: hearsResults)
    }

    private var deliveryFooter: String {
        let preferences = model.settings.macNotificationPreferences
        let quiet = preferences.quietResults
            ? "Results go straight to Notification Center, without a sound or banner. "
            : "Results play a sound and show a banner. "
        let pace = preferences.pace == .every
            ? "Every result alerts."
            : "After one alerts, the rest in the next \(preferences.pace.span) are skipped; their chats still show what happened."
        return quiet + pace
    }

    /// One of the Mac alerts' delivery preferences; a change goes to Aux with the kinds.
    private func notificationPreference<Value>(_ path: WritableKeyPath<RemotePushPreferences, Value>) -> Binding<Value> {
        Binding(get: { model.settings.macNotificationPreferences[keyPath: path] }, set: { value in
            model.settings.macNotificationPreferences[keyPath: path] = value
            model.remote.updateNotificationPreferences()
        })
    }

    private func notificationToggle(_ title: String, kind: RemotePushKind) -> some View {
        Toggle(title, isOn: Binding(get: { model.settings.macNotificationKinds.contains(kind) }, set: { isOn in
            if isOn { model.settings.macNotificationKinds.insert(kind) }
            else { model.settings.macNotificationKinds.remove(kind) }
            model.remote.updateNotificationPreferences()
        }))
        .foregroundStyle(palette.ink)
    }

    private func localNotificationToggle(_ title: String, kind: LocalNotificationKind) -> some View {
        Toggle(title, isOn: Binding(get: { model.settings.localNotificationKinds.contains(kind) }, set: { isOn in
            if isOn { model.settings.localNotificationKinds.insert(kind) }
            else {
                model.settings.localNotificationKinds.remove(kind)
                Task { await model.notifier.removeDisabledScheduledAlerts() }
            }
        }))
        .foregroundStyle(palette.ink)
    }

    private func openNotifications() async {
        if model.notifier.status == .notDetermined {
            await model.notifier.requestIfNeeded()
            await model.remote.enableAlerts(ask: false)
        } else if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
            await UIApplication.shared.open(url)
        }
    }

    private var macTitle: String {
        if model.remote.reachesMacs { return model.remote.host?.name ?? "Your Mac" }
        return model.link.pairedMac?.name ?? "Use Your Mac from Here"
    }

    private var macDetail: String {
        let remote = model.remote
        if remote.reachesMacs {
            switch remote.host?.state {
            case .online where remote.needsPairing: return "Not paired with this \(Device.kind)"
            case .online: return "Ready for remote sessions"
            case .offline: return "Offline"
            case .disabled: return "Remote Control is off"
            case nil: return remote.hasLoaded ? "No Mac on this account yet" : "Looking for your Mac…"
            }
        }
        if model.isPaired { return model.link.statusText }
        return "Start its chats and answer what it asks"
    }
    /// Light, dark or following the system, for the Space you're in.
    private var modeBinding: Binding<SpaceTheme.Mode> {
        Binding {
            model.theme(for: model.activeSpace).mode
        } set: { mode in
            var theme = model.theme(for: model.activeSpace)
            theme.mode = mode
            model.setActiveTheme(theme)
        }
    }

    private var modelSummary: String {
        guard let choice = model.agent.effectiveModel else { return "Not set up" }
        return choice.provider == .onDevice ? "On-device" : choice.modelID
    }

    /// The title on one line with its detail beside it; where the two don't fit (accessibility text sizes), the detail goes
    /// under the title, so a title never breaks inside a word.
    private func row(_ title: String, symbol: String, detail: String? = nil) -> some View {
        let name = Text(title).font(AuxFont.callout)
        let summary = detail.map { Text($0).font(AuxFont.meta).foregroundStyle(palette.inkTertiary) }
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) {
                SettingsGlyph(symbol: symbol)
                name.fixedSize()
                if let summary {
                    Spacer(minLength: 12)
                    summary.lineLimit(1)
                }
            }
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                SettingsGlyph(symbol: symbol)
                VStack(alignment: .leading, spacing: 2) {
                    name
                    summary?.lineLimit(2)
                }
                Spacer(minLength: 0)
            }
        }
    }
}

/// Settings › Theme: Aux's designed themes and custom colors for the Space you're in, applied as you pick.
struct ThemeSettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        ScrollView {
            ThemeChooser(theme: Binding(get: { model.theme(for: model.activeSpace) }, set: { model.setActiveTheme($0) }), showsMode: false)
                .frame(maxWidth: Layout.reading)
                .padding(22)
                .frame(maxWidth: .infinity)
        }
        .background { SpaceBackdrop(palette: palette, lit: true) }
        .toggleStyle(AuxSwitchToggleStyle(tint: palette.controlTintColor))
        .navigationTitle("Theme")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { model.refreshSystemAppearance() }
    }
}

/// How Aux works with password managers: on the phone through iOS AutoFill, on the Mac
/// through the manager's browser extension. The agent never handles passwords.
struct PasswordsInfoView: View {
    var provider: PasswordAutoFillProvider? = nil
    @Environment(\.palette) private var palette
    @State private var settingsFailed = false

    var body: some View {
        List {
            Group {
                Section {
                    VStack(alignment: .leading, spacing: 10) {
                        Image(systemName: "key.fill")
                            .font(.system(size: 26, weight: .semibold))
                            .foregroundStyle(palette.accentColor)
                        Text(provider.map { "Set up \($0.name) AutoFill" } ?? "Use your password manager")
                            .font(AuxFont.title)
                        Text("Aux hands sign-ins to you through iOS AutoFill and never sees your passwords.")
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                    }
                    .padding(.vertical, 6)
                }
                Section("Turn it on") {
                    step(1, provider.map { "Install the \($0.name) app on this device and finish its setup." }
                         ?? "Install your password manager’s app on this device and finish its setup.")
                    step(2, "Go to General › AutoFill & Passwords.")
                    step(3, "Turn on AutoFill Passwords and Passkeys, then select \(provider?.name ?? "your password manager").")
                    Button("Open AutoFill Settings") {
                        Task {
                            do {
                                try await ASSettingsHelper.openCredentialProviderAppSettings()
                            } catch {
                                settingsFailed = true
                            }
                        }
                    }
                }
                Section("If your provider is missing") {
                    step(nil, "Open and unlock \(provider?.name ?? "your password manager"), then return to AutoFill & Passwords. Update the app if it still doesn’t appear.")
                }
                Section {
                    step(nil, "Tap a sign-in field on any site and choose your login above the keyboard, or tap the key to search your vault.")
                    step(nil, "If the key is missing, touch and hold the field, then choose AutoFill › Passwords.")
                } header: {
                    Text("Signing in")
                } footer: {
                    Text("On your Mac, add your password manager's browser extension to Aux.")
                }
            }
            .themedRows()
        }
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .navigationTitle("Passwords")
        .navigationBarTitleDisplayMode(.inline)
        .alert("Open AutoFill settings manually", isPresented: $settingsFailed) {
            Button("OK", role: .cancel) {}
        } message: {
            Text("Open the Settings app, then go to General › AutoFill & Passwords.")
        }
    }

    private func step(_ number: Int?, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            if let number {
                Text("\(number)")
                    .font(AuxFont.meta)
                    .frame(width: 22, height: 22)
                    .background(palette.ink.opacity(0.1), in: .circle)
            }
            Text(text).font(AuxFont.callout)
        }
    }
}

struct AISettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var refresh = 0

    var body: some View {
        Form {
            Group {
                Section {
                    Text("Keys stay in this \(Device.kind)'s Keychain and go only to their provider.")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .listRowBackground(Color.clear)
                }

                Section("Providers") {
                    ForEach(AIProviderKind.allCases) { provider in
                        NavigationLink {
                            ProviderKeyView(provider: provider) { refresh += 1 }
                        } label: {
                            HStack(spacing: 12) {
                                PhoneProviderTile(provider: provider, size: 26)
                                Text(provider.title).font(AuxFont.callout)
                                Spacer()
                                status(for: provider)
                            }
                        }
                    }
                }
                .id(refresh)

                if !model.ai.configuredProviders().isEmpty {
                    Section("Model") {
                        NavigationLink {
                            ModelPickerView()
                        } label: {
                            let choice = model.agent.effectiveModel
                            VStack(alignment: .leading, spacing: 2) {
                                Text(choice.map { $0.provider == .onDevice ? "Apple Intelligence" : $0.modelID } ?? "Choose a model")
                                    .font(AuxFont.row)
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                Text(choice?.provider.title ?? "")
                                    .font(AuxFont.meta)
                                    .foregroundStyle(palette.inkTertiary)
                            }
                        }
                        if let choice = model.agent.effectiveModel, choice.provider != .onDevice {
                            Picker("Effort", selection: Binding(
                                get: { model.settings.model?.thinking ?? .medium },
                                set: { level in
                                    var updated = model.settings.model ?? choice
                                    updated.thinking = level
                                    model.settings.model = updated
                                }
                            )) {
                                ForEach(ThinkingLevel.allCases) { level in
                                    Text(level.title).tag(level)
                                }
                            }
                        }
                    }
                    .id(refresh)

                    if model.ai.configuredProviders().contains(where: { $0 != .onDevice }) {
                        Section {
                            NavigationLink {
                                ModelPickerView(role: .step)
                            } label: {
                                let step = model.settings.stepModel
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(step?.modelID ?? "Same as main model")
                                        .font(AuxFont.row)
                                        .foregroundStyle(palette.ink)
                                        .lineLimit(1)
                                    if let step {
                                        Text(step.provider.title)
                                            .font(AuxFont.meta)
                                            .foregroundStyle(palette.inkTertiary)
                                    }
                                }
                            }
                        } header: {
                            Text("Step Model")
                        } footer: {
                            Text("Optional. A faster model for the steps in between; your main model writes the answers.")
                        }
                        .id(refresh)
                    }
                }
            }
            .themedRows()
        }
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .navigationTitle("AI Models")
    }

    @ViewBuilder
    private func status(for provider: AIProviderKind) -> some View {
        if provider == .onDevice {
            switch AIService.onDeviceStatus {
            case .available: Text("Ready").font(AuxFont.meta).foregroundStyle(RemoteTone.attention(palette.isDark))
            case .unavailable: Text("Unavailable").font(AuxFont.meta).foregroundStyle(palette.inkTertiary)
            }
        } else if provider.isCustom {
            if CustomEndpointStore.baseURL(for: provider) != nil {
                Text("Configured").font(AuxFont.meta).foregroundStyle(RemoteTone.attention(palette.isDark))
            } else {
                Text("Set URL").font(AuxFont.meta).foregroundStyle(palette.inkTertiary)
            }
        } else if model.ai.keys.key(for: provider) != nil {
            Text("Key added").font(AuxFont.meta).foregroundStyle(RemoteTone.attention(palette.isDark))
        } else {
            Text("Add key").font(AuxFont.meta).foregroundStyle(palette.inkTertiary)
        }
    }
}

/// Every model each of your providers offers: search it, filter by maker, pick one.
struct ModelPickerView: View {
    enum Role { case main, step }
    var role: Role = .main

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var provider: AIProviderKind?
    @State private var catalogs: [AIProviderKind: [AIModelInfo]] = [:]
    @State private var failures: [AIProviderKind: String] = [:]
    @State private var vendor: String?
    @State private var query = ""

    private var providers: [AIProviderKind] { model.ai.configuredProviders().filter { role == .main || $0 != .onDevice } }
    private var chosen: AIModelChoice? { role == .main ? model.agent.effectiveModel : model.settings.stepModel }
    private var current: AIProviderKind { provider ?? chosen?.provider ?? model.agent.effectiveModel.flatMap { providers.contains($0.provider) ? $0.provider : nil } ?? providers.first ?? .onDevice }

    var body: some View {
        List {
            Group {
                if role == .main, let choice = chosen {
                    Section {
                        HStack(spacing: 10) {
                            PhoneProviderTile(provider: choice.provider, size: 18)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(PhoneModelButton.name(choice))
                                    .font(AuxFont.body)
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                Text(choice.provider.title)
                                    .font(AuxFont.meta)
                                    .foregroundStyle(palette.inkSecondary)
                            }
                            Spacer(minLength: 8)
                            Image(systemName: "checkmark")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(palette.ink)
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityAddTraits(.isSelected)
                        if choice.provider != .onDevice { effortMenu(choice) }
                    } header: {
                        Text("In use")
                    }
                }
                if role == .step {
                    Section {
                        Button {
                            Haptics.success()
                            model.settings.stepModel = nil
                            dismiss()
                        } label: {
                            HStack {
                                Text("Same as main model")
                                    .font(AuxFont.row)
                                    .foregroundStyle(palette.ink)
                                Spacer()
                                if model.settings.stepModel == nil {
                                    Image(systemName: "checkmark")
                                        .font(.system(size: 14, weight: .bold))
                                        .foregroundStyle(palette.accentColor)
                                }
                            }
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    } footer: {
                        Text("Fast picks: \(AIService.suggestedStepModels(for: current).joined(separator: ", ")).")
                    }
                }
                if providers.count > 1 {
                    Section {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(providers) { item in
                                    chip(item == .onDevice ? "Apple" : item.title, provider: item, selected: item == current) {
                                        provider = item
                                        vendor = nil
                                    }
                                }
                            }
                            .padding(.horizontal, 20)
                        }
                        .scrollClipDisabled()
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                    }
                }

                let vendors = vendorList
                if vendors.count > 1 {
                    Section {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                chip("All", selected: vendor == nil) { vendor = nil }
                                ForEach(vendors, id: \.self) { name in
                                    chip(Self.vendorTitle(name), selected: vendor == name) { vendor = name }
                                }
                            }
                            .padding(.horizontal, 20)
                        }
                        .scrollClipDisabled()
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                    }
                }

                Section {
                    if current != .onDevice, catalogs[current] == nil, failures[current] == nil {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Loading \(current.title) models…")
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                        }
                    }
                    ForEach(filtered) { info in
                        row(info)
                    }
                    if let custom = customID {
                        Button {
                            choose(custom)
                        } label: {
                            Label("Use “\(custom)”", systemImage: "keyboard")
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.accentColor)
                        }
                    }
                } header: {
                    HStack(spacing: 8) {
                        PhoneProviderTile(provider: current, size: 18)
                        Text(current == .onDevice ? "Apple Intelligence" : current.title)
                            .font(AuxFont.row)
                            .foregroundStyle(palette.ink)
                    }
                    .textCase(nil)
                    .accessibilityAddTraits(.isHeader)
                } footer: {
                    if let failure = failures[current] {
                        Text("Couldn't load the full list (\(failure)). These are good picks, or type any model ID in search.")
                    } else if current != .onDevice {
                        Text("Models marked Tools can search the web, read pages and open tabs for you.")
                    }
                }
            }
            .themedRows()
        }
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .navigationTitle(role == .main ? "Choose Model" : "Step Model")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search \(current == .onDevice ? "models" : current.title + " models")")
        .task(id: current) { await load(current) }
        .animation(Motion.snappy, value: vendor)
        .animation(Motion.snappy, value: current)
    }

    private var catalog: [AIModelInfo] {
        if current == .onDevice { return [AIModelInfo(id: AIModelChoice.onDevice.modelID, name: "Apple Intelligence")] }
        return catalogs[current] ?? (failures[current] != nil ? AIService.suggestedModels(for: current).map { AIModelInfo(id: $0) } : [])
    }

    private var vendorList: [String] {
        guard current == .aiGateway || current == .openRouter else { return [] }
        var seen = Set<String>()
        return catalog.compactMap(\.vendor).filter { seen.insert($0).inserted }
    }

    private var filtered: [AIModelInfo] {
        let words = query.lowercased().split(whereSeparator: \.isWhitespace)
        return catalog.filter { info in
            (vendor == nil || info.vendor == vendor)
                && words.allSatisfy { word in info.id.lowercased().contains(word) || info.name.lowercased().contains(word) }
        }
    }

    private var customID: String? {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard current != .onDevice, trimmed.count > 2, !trimmed.contains(" "), !catalog.contains(where: { $0.id == trimmed }) else { return nil }
        return trimmed
    }

    static func matchesChoice(_ chosen: AIModelChoice?, provider: AIProviderKind, modelID: String) -> Bool {
        chosen?.provider == provider && chosen?.modelID == modelID
    }

    static func makeChoice(provider: AIProviderKind, modelID: String, role: Role, existing: AIModelChoice?) -> AIModelChoice {
        let thinking = role == .main && provider != .onDevice ? existing?.thinking : nil
        return AIModelChoice(provider: provider, modelID: modelID, thinking: thinking)
    }

    private func row(_ info: AIModelInfo) -> some View {
        let selected = Self.matchesChoice(chosen, provider: current, modelID: info.id)
        return Button {
            choose(info.id)
        } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(info.name)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    HStack(spacing: 6) {
                        if info.name != info.id {
                            Text(info.id)
                                .font(AuxFont.code)
                                .foregroundStyle(palette.inkTertiary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        if let context = info.contextWindow, context > 0 {
                            badge(Self.tokens(context))
                        }
                        if info.supportsTools == true, current != .onDevice {
                            badge("Tools")
                        }
                    }
                }
                Spacer(minLength: 8)
                if selected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(palette.ink)
                }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func badge(_ text: String) -> some View {
        Text(text)
            .font(AuxFont.label)
            .foregroundStyle(palette.inkSecondary)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(palette.ink.opacity(0.08), in: .capsule)
    }

    private func chip(_ title: String, provider: AIProviderKind? = nil, selected: Bool, action: @escaping () -> Void) -> some View {
        Button {
            Haptics.tick()
            action()
        } label: {
            HStack(spacing: 7) {
                if let provider { PhoneProviderTile(provider: provider, size: 18) }
                Text(title)
                    .font(AuxFont.row)
                    .foregroundStyle(selected ? (palette.isDark ? Brand.night : Brand.paper) : palette.ink)
            }
            .padding(.leading, provider == nil ? 14 : 8)
            .padding(.trailing, 14)
            .padding(.vertical, 7)
            .frame(minHeight: 34)
            .background(selected ? palette.ink : palette.ink.opacity(0.08), in: .capsule)
        }
        .buttonStyle(.pressable)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    /// How hard the model thinks, as the Mac chat's picker shows it: one row, the level on its right, a menu to change it.
    private func effortMenu(_ choice: AIModelChoice) -> some View {
        let level = model.settings.model?.thinking ?? .medium
        return Menu {
            ForEach(ThinkingLevel.allCases) { option in
                Button {
                    Haptics.tick()
                    var updated = model.settings.model ?? choice
                    updated.thinking = option
                    model.settings.model = updated
                } label: {
                    if option == level { Label(option.title, systemImage: "checkmark") } else { Text(option.title) }
                }
            }
        } label: {
            LabeledContent {
                HStack(spacing: 6) {
                    Text(level.title)
                    Image(systemName: "chevron.up.chevron.down").imageScale(.small)
                }
                .foregroundStyle(palette.inkSecondary)
            } label: {
                Text("Effort").foregroundStyle(palette.ink)
            }
        }
        .accessibilityLabel("Effort")
        .accessibilityValue(level.title)
    }

    private func choose(_ id: String) {
        Haptics.success()
        let choice = Self.makeChoice(provider: current, modelID: id, role: role, existing: model.settings.model)
        if role == .main { model.settings.model = choice } else { model.settings.stepModel = choice }
        dismiss()
    }

    private func load(_ provider: AIProviderKind) async {
        guard provider != .onDevice, catalogs[provider] == nil else { return }
        do {
            let list = try await model.ai.catalog(for: provider)
            catalogs[provider] = list.isEmpty ? AIService.suggestedModels(for: provider).map { AIModelInfo(id: $0) } : list
        } catch {
            failures[provider] = error.localizedDescription
        }
    }

    static func vendorTitle(_ vendor: String) -> String {
        switch vendor {
        case "openai": "OpenAI"
        case "xai": "xAI"
        case "deepseek": "DeepSeek"
        case "zai": "Z.ai"
        case "moonshotai": "Moonshot"
        case "meta-llama": "Meta"
        default: vendor.prefix(1).uppercased() + vendor.dropFirst()
        }
    }

    static func tokens(_ count: Int) -> String {
        count >= 1_000_000 ? "\(count / 1_000_000)M" : "\(count / 1_000)K"
    }
}
private struct ProviderKeyView: View {
    let provider: AIProviderKind
    var onChange: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var key = ""
    @State private var endpoint = ""
    @State private var checking = false
    @State private var result: String?

    private var canSave: Bool {
        if checking { return false }
        if provider.isCustom {
            let trimmed = endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
            return URL(string: trimmed).flatMap { ["http", "https"].contains($0.scheme?.lowercased() ?? "") && $0.host() != nil ? $0 : nil } != nil
        }
        return !key.trimmingCharacters(in: .whitespaces).isEmpty
    }

    private var isConfigured: Bool {
        model.ai.isConfigured(provider)
    }

    var body: some View {
        Form {
            Group {
                if provider == .onDevice {
                    Section {
                        switch AIService.onDeviceStatus {
                        case .available:
                            Label("Apple Intelligence is ready on this \(Device.kind).", systemImage: "checkmark.seal.fill")
                        case .unavailable(let reason):
                            Label(reason, systemImage: "exclamationmark.triangle")
                        }
                    } footer: {
                        Text("Private and free. Best for summaries and short questions.")
                    }
                } else {
                    if provider.isCustom {
                        Section {
                            TextField(provider.endpointPlaceholder, text: $endpoint, prompt: palette.prompt(provider.endpointPlaceholder))
                                .font(AuxFont.code)
                                .keyboardType(.URL)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                        } header: {
                            Text("Base URL")
                        } footer: {
                            Text("Works with Ollama, LM Studio, vLLM, Tailscale GPU hosts, Cloudflare AI Gateway, or any compatible proxy.")
                        }
                    }
                    Section {
                        SecureField(provider.keyPlaceholder, text: $key, prompt: palette.prompt(provider.keyPlaceholder))
                            .font(AuxFont.code)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    } header: {
                        Text(provider.isCustom ? "API key (optional)" : "\(provider.title) API key")
                    } footer: {
                        if let url = provider.keyHelpURL {
                            Link("Get a key from \(provider.title)", destination: url)
                        }
                    }
                    Section {
                        Button {
                            Task { await save() }
                        } label: {
                            HStack {
                                Text(checking ? "Checking…" : provider.isCustom ? "Save Endpoint" : "Save Key")
                                if checking { Spacer(); ProgressView() }
                            }
                        }
                        .disabled(!canSave)
                        if isConfigured {
                            Button(provider.isCustom ? "Remove Endpoint" : "Remove Key", role: .destructive) {
                                model.ai.keys.setKey(nil, for: provider)
                                if provider.isCustom { CustomEndpointStore.setBaseURL(nil, for: provider) }
                                if model.settings.model?.provider == provider { model.settings.model = nil }
                                if model.settings.stepModel?.provider == provider { model.settings.stepModel = nil }
                                Haptics.close()
                                onChange()
                                dismiss()
                            }
                            .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                        }
                    } footer: {
                        if let result { Text(result) }
                    }
                }
            }
            .themedRows()
        }
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .navigationTitle(provider.title)
        .onAppear {
            key = model.ai.keys.key(for: provider) ?? ""
            if provider.isCustom { endpoint = CustomEndpointStore.baseURLString(for: provider) ?? "" }
        }
    }

    private func save() async {
        checking = true
        defer { checking = false }
        if provider.isCustom { CustomEndpointStore.setBaseURL(endpoint, for: provider) }
        model.ai.keys.setKey(key, for: provider)
        do {
            let list = try await model.ai.models(for: provider)
            Haptics.success()
            if model.settings.model == nil {
                model.settings.model = AIModelChoice(provider: provider, modelID: list.first ?? AIService.defaultModel(for: provider))
            }
            onChange()
            dismiss()
        } catch {
            Haptics.warning()
            result = "Saved, but \(provider.title) didn't list models yet: \(error.localizedDescription)"
            onChange()
        }
    }
}

struct AgentSettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        Form {
            Group {
                Section {
                    HStack {
                        Spacer()
                        AgentOrb(look: model.agentIdentity.look, size: 84)
                            .accessibilityHidden(true)
                        Spacer()
                    }
                    .listRowBackground(Color.clear)
                }
                if model.isPaired {
                    Section {
                        Text("Set on your Mac, in Aux › Settings › Agent.")
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                    }
                } else {
                    Section("Look") {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 16) {
                                ForEach(AgentLook.allCases.filter { $0 != .custom }, id: \.self) { look in
                                    Button {
                                        Haptics.tick()
                                        model.setLocalAgentLook(look)
                                    } label: {
                                        VStack(spacing: 6) {
                                            AgentOrb(look: look, size: 52)
                                                .overlay {
                                                    if model.agentIdentity.look == look {
                                                        Circle().stroke(palette.ink, lineWidth: 2).padding(-5)
                                                    }
                                                }
                                            Text(look.title)
                                                .font(AuxFont.meta)
                                                .foregroundStyle(palette.inkSecondary)
                                        }
                                    }
                                    .buttonStyle(.pressable)
                                    .accessibilityAddTraits(model.agentIdentity.look == look ? .isSelected : [])
                                }
                            }
                            .padding(.vertical, 10)
                            .padding(.horizontal, 8)
                        }
                    }
                }
            }
            .themedRows()
        }
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .navigationTitle("Your Agent")
    }
}

private struct BraveSearchKeyView: View {
    var onChange: () -> Void = {}
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var key = ""
    @State private var hasSavedKey = HeadlessReader.braveKey() != nil

    var body: some View {
        Form {
            Group {
                Section {
                    SecureField("BSA…", text: $key, prompt: palette.prompt("BSA…"))
                        .font(AuxFont.code)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } header: {
                    Text("Brave Search API key")
                } footer: {
                    Text("Optional. Lets Research and web search query Brave directly, even while Aux is in the background.")
                }
                Section {
                    Button("Save Key") {
                        HeadlessReader.setBraveKey(key)
                        hasSavedKey = HeadlessReader.braveKey() != nil
                        onChange()
                        Haptics.success()
                        dismiss()
                    }
                    .disabled(key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    if hasSavedKey {
                        Button("Remove Key", role: .destructive) {
                            HeadlessReader.setBraveKey(nil)
                            hasSavedKey = false
                            onChange()
                            Haptics.close()
                            dismiss()
                        }
                        .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                    }
                }
            }
            .themedRows()
        }
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .navigationTitle("Brave Search")
        .onAppear {
            let current = HeadlessReader.braveKey()
            key = current ?? ""
            hasSavedKey = current != nil
        }
    }
}

private struct TrustedSitesView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var newHost = ""

    private var normalizedHost: String? { TrustedHost.normalize(newHost) }

    var body: some View {
        Form {
            Group {
                Section {
                    HStack {
                        TextField("example.com", text: $newHost, prompt: palette.prompt("example.com"))
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                            .submitLabel(.done)
                            .onSubmit(addHost)
                        Button("Add", action: addHost)
                            .disabled(normalizedHost == nil)
                    }
                } header: {
                    Text("Do not ask again on")
                } footer: {
                    Text("On these sites, this device’s agent acts without stopping for confirmation cards.")
                }
                if !model.settings.trustedAgentHosts.isEmpty {
                    Section("Allowed sites") {
                        ForEach(model.settings.trustedAgentHosts.sorted(), id: \.self) { host in
                            HStack {
                                Text(host).font(AuxFont.callout)
                                Spacer()
                                Button("Remove", role: .destructive) {
                                    model.settings.trustedAgentHosts.remove(host)
                                }
                                .font(AuxFont.meta)
                                .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                            }
                        }
                    }
                }
            }
            .themedRows()
        }
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .navigationTitle("Trusted Sites")
    }

    private func addHost() {
        guard let host = normalizedHost else { return }
        model.settings.trustedAgentHosts.insert(host)
        newHost = ""
        Haptics.success()
    }
}

extension RemoteUpdatesStatus {
    // The Mac lists jobs in creation order. Each batch advances updatedAt for every CLI,
    // even after one of its earlier targets has been retried in a newer job.
    private func latestJob(where matches: (RemoteUpdateJob) -> Bool) -> RemoteUpdateJob? {
        jobs?.reversed().filter(matches).max {
            ($0.startedAt ?? $0.updatedAt ?? .distantPast) < ($1.startedAt ?? $1.updatedAt ?? .distantPast)
        }
    }

    var cliDiscoveryJob: RemoteUpdateJob? {
        guard let job = latestJob(where: { $0.targets != ["browser"] }), job.targets.isEmpty else { return nil }
        return job
    }

    func jobMessage(for target: String, waitingForReconnect: Bool) -> String? {
        let job = latestJob { $0.targets.contains(target) }
        // A later desktop update has a live result but no asynchronous job.
        var lastJob = job?.updatedAt ?? job?.startedAt ?? .distantPast
        if let job, job.targets.count > 1, job.results.contains(where: { $0.id == target }) {
            // For a finished CLI, the Mac's per-tool result includes retries during the rest of the batch.
            lastJob = job.startedAt ?? lastJob
        }
        if target == "browser" {
            if let check = lastBrowserCheck, let time = check.checkedAt, time > lastJob { return check.message }
        } else if let update = clis.first(where: { $0.id == target })?.lastUpdate, let time = update.at, time > lastJob {
            if !update.ok { return update.error ?? "Update failed." }
            return update.newVersion.map { "Updated to \($0)" } ?? "Updated"
        }
        return job?.message(for: target, waitingForReconnect: waitingForReconnect)
    }
}

private struct MacUpdatesView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.scenePhase) private var scenePhase
    @State private var latestRead = UUID()
    @State private var status: RemoteUpdatesStatus?
    @State private var loading = true
    @State private var problem: String?
    @State private var unsupported = false
    @State private var checkingBrowser = false
    @State private var browserMessage: String?
    @State private var updatingCliID: String?
    @State private var updatingAll = false
    @State private var updatingOnlyOutdated = false
    /// The Mac's warm agent CLI processes; nil on a Mac that doesn't report them.
    @State private var poolStatus: RemoteCliPoolStatus?
    @State private var recyclingPID: Int?
    @State private var recyclingAll = false

    private var macName: String { model.remote.host?.name ?? "your Mac" }

    private var activeJobs: [RemoteUpdateJob] { status?.jobs?.filter(\.active) ?? [] }
    private var browserBusy: Bool { checkingBrowser || activeJobs.contains { $0.targets.contains("browser") } }
    private var cliBusy: Bool { activeJobs.contains { $0.targets != ["browser"] } }

    var body: some View {
        Form {
            Group {
                if loading && status == nil {
                    Section {
                        LoadingSkeleton(.rows, count: 3)
                            .padding(.vertical, 6)
                            .accessibilityLabel("Checking updates on \(macName)")
                    }
                } else if unsupported {
                    Section {
                        Text("Update Aux on \(macName) to check for browser and agent CLI updates remotely.")
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                } else if let problem, status == nil {
                    Section {
                        VStack(alignment: .leading, spacing: 10) {
                            Text(problem)
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                            Button("Try Again") { Task { await load(refresh: true) } }
                                .font(AuxFont.row)
                        }
                        .padding(.vertical, 4)
                    }
                } else if let status {
                    Section {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Aux Browser")
                                .font(AuxFont.row)
                                .foregroundStyle(palette.ink)
                            Text(browserDetail(status))
                                .font(AuxFont.meta)
                                .foregroundStyle(palette.inkTertiary)
                            if let msg = status.jobMessage(for: "browser", waitingForReconnect: problem != nil) ?? browserMessage ?? status.lastBrowserCheck?.message, !msg.isEmpty {
                                Text(msg)
                                    .font(AuxFont.meta)
                                    .foregroundStyle(palette.inkSecondary)
                                    .padding(.top, 2)
                            }
                        }
                        .padding(.vertical, 2)

                        Button {
                            Task { await triggerBrowserUpdate(preferHomebrew: false) }
                        } label: {
                            HStack {
                                Text(browserBusy ? "Checking for Updates…" : "Check for Aux Updates")
                                    .font(AuxFont.row)
                                Spacer()
                                if browserBusy {
                                    ProgressView().controlSize(.small)
                                }
                            }
                        }
                        .disabled(browserBusy)

                        if status.homebrew.brewInstalled && status.homebrew.auxInstalledViaHomebrew {
                            Button {
                                Task { await triggerBrowserUpdate(preferHomebrew: true) }
                            } label: {
                                HStack {
                                    Text("Upgrade Aux via Homebrew")
                                        .font(AuxFont.row)
                                    Spacer()
                                    if browserBusy {
                                        ProgressView().controlSize(.small)
                                    }
                                }
                            }
                            .disabled(browserBusy)
                        }
                    } header: {
                        Text("Aux on \(macName)")
                    } footer: {
                        if status.homebrew.brewInstalled && !status.homebrew.auxInstalledViaHomebrew {
                            Text("Homebrew is available on \(macName). You can also install Aux with `\(status.homebrew.installCommand)`.")
                        }
                    }

                    Section {
                        if status.clis.isEmpty {
                            Text("No local agent CLIs detected on \(macName).")
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                        } else {
                            ForEach(status.clis) { cli in
                                let busy = updatingCliID == cli.id || updatingAll || cli.updating || activeJobs.contains { job in
                                    job.targets.contains(cli.id) && !job.results.contains { $0.id == cli.id }
                                }
                                HStack(spacing: 12) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(cli.product)
                                            .font(AuxFont.row)
                                            .foregroundStyle(palette.ink)
                                        Text(cliDetail(cli))
                                            .font(AuxFont.meta.monospacedDigit())
                                            .foregroundStyle(cli.hasAvailableUpdate ? RemoteTone.attention(palette.isDark) : palette.inkTertiary)
                                            .fixedSize(horizontal: false, vertical: true)
                                        if let message = status.jobMessage(for: cli.id, waitingForReconnect: problem != nil) {
                                            Text(message)
                                                .font(AuxFont.meta)
                                                .foregroundStyle(palette.inkSecondary)
                                                .fixedSize(horizontal: false, vertical: true)
                                        }
                                    }
                                    Spacer(minLength: 8)
                                    if busy {
                                        ProgressView().controlSize(.small)
                                    } else if cli.canUpdate {
                                        Button("Update") {
                                            Task { await updateCli(cli) }
                                        }
                                        .buttonStyle(.borderless)
                                        .font(AuxFont.meta)
                                    } else {
                                        Text("Manual")
                                            .font(AuxFont.meta)
                                            .foregroundStyle(palette.inkTertiary)
                                    }
                                }
                            }
                            if status.updatableCliCount > 1 {
                                if status.outdatedCliCount > 0 {
                                    updateAllButton(onlyOutdated: true, title: "Update All Outdated", busyTitle: "Updating Outdated CLIs…")
                                }
                                updateAllButton(onlyOutdated: false, title: "Update All Agent CLIs", busyTitle: "Updating All CLIs…")
                            }
                        }
                    } header: {
                        Text("Agent CLIs")
                    } footer: {
                        if let batch = status.cliDiscoveryJob {
                            if batch.active { Text("Checking installed CLIs on \(macName)…") }
                            else if let error = batch.error { Text(error) }
                        }
                        Text("Updates run directly on \(macName) using each CLI's Homebrew, npm, or native updater.")
                    }

                    if let poolStatus { poolSection(poolStatus) }
                }
            }
            .themedRows()
        }
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .navigationTitle("Mac & CLI Updates")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load(refresh: true) }
        .task(id: [scenePhase == .active, model.remote.isReady, !activeJobs.isEmpty]) {
            guard scenePhase == .active else { return }
            await load(refresh: false)
            while !Task.isCancelled, !activeJobs.isEmpty, model.remote.isReady {
                do { try await Task.sleep(for: .seconds(problem == nil ? 2 : 5)) } catch { return }
                await load(refresh: false)
            }
        }
    }

    private func reportCompletion(_ job: RemoteUpdateJob) {
        switch job.status {
        case .queued, .running: return
        case .completed:
            Haptics.success()
            model.showToast("checkmark.circle", job.result?["message"]?.text ?? "Updates complete on \(macName)")
        case .failed, .unknown:
            Haptics.warning()
            model.showToast("exclamationmark.triangle", job.error ?? "Check the update results on \(macName).")
        }
    }

    private func browserDetail(_ status: RemoteUpdatesStatus) -> String {
        var parts: [String] = []
        if let v = status.browserVersion, !v.isEmpty { parts.append("v\(v)") }
        if !status.daemonVersion.isEmpty { parts.append("Daemon \(status.daemonVersion)") }
        if !status.browserReachable { parts.append("Browser closed") }
        return parts.isEmpty ? "Version unavailable" : parts.joined(separator: " · ")
    }

    /// The installed version, and the newer one upstream when there is one.
    private func cliDetail(_ cli: RemoteCliUpdateItem) -> String {
        let installed = cli.version.flatMap { $0.isEmpty ? nil : "v\(Self.bareVersion($0))" }
        var parts: [String] = []
        var shownSource: String?
        if cli.updateAvailable, let latest = cli.latestVersion, !latest.isEmpty {
            shownSource = cli.latestSource
            parts.append("\(installed ?? "Installed") → v\(Self.bareVersion(latest))\(shownSource.map { " (\($0))" } ?? "")")
            if cli.needsUpdate { parts.append("Update recommended") }
        } else {
            parts.append(installed ?? "Version unknown")
            parts.append(cli.needsUpdate ? "Update recommended" : cli.latestVersion == nil ? "Compatible" : "Up to date")
        }
        if cli.installMethod != "unknown", shownSource?.caseInsensitiveCompare(cli.installMethod) != .orderedSame {
            parts.append(cli.installMethod)
        }
        return parts.joined(separator: " · ")
    }

    private static func bareVersion(_ version: String) -> String {
        version.hasPrefix("v") ? String(version.dropFirst()) : version
    }

    private func updateAllButton(onlyOutdated: Bool, title: String, busyTitle: String) -> some View {
        let busy = updatingAll && updatingOnlyOutdated == onlyOutdated
        return Button {
            Task { await updateAllClis(onlyOutdated: onlyOutdated) }
        } label: {
            HStack {
                Text(busy ? busyTitle : title)
                    .font(AuxFont.row)
                Spacer()
                if busy {
                    ProgressView().controlSize(.small)
                }
            }
        }
        .disabled(updatingAll || updatingCliID != nil || cliBusy)
    }

    /// Agent CLIs the Mac keeps running between turns, so the next one starts warm.
    private func poolSection(_ pool: RemoteCliPoolStatus) -> some View {
        Section {
            if pool.processes.isEmpty {
                Text("No warm CLI processes running on \(macName).")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
            } else {
                ForEach(pool.processes) { process in
                    HStack(spacing: 12) {
                        ProviderTile(provider: process.provider, size: 28)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text([process.kind == .warm ? model.remote.providerDisplayName(process.provider) : process.kind.label, process.model]
                                .compactMap { $0 }.joined(separator: " · "))
                                .font(AuxFont.row)
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                            Text(poolDetail(process))
                                .font(AuxFont.meta.monospacedDigit())
                                .foregroundStyle(palette.inkTertiary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .accessibilityElement(children: .combine)
                        Spacer(minLength: 8)
                        if recyclingPID == process.pid {
                            ProgressView().controlSize(.small)
                        } else {
                            Button("Recycle") { Task { await recycle(pid: process.pid) } }
                                .buttonStyle(.borderless)
                                .font(AuxFont.meta)
                                .disabled(recyclingPID != nil || recyclingAll)
                                .accessibilityLabel("Recycle process \(process.pid)")
                        }
                    }
                }
                if pool.summary.idle > 0 {
                    Button {
                        Task { await recycle(pid: nil) }
                    } label: {
                        HStack {
                            Text(recyclingAll ? "Recycling Idle CLIs…" : "Recycle All Idle")
                                .font(AuxFont.row)
                            Spacer()
                            if recyclingAll { ProgressView().controlSize(.small) }
                        }
                    }
                    .disabled(recyclingAll || recyclingPID != nil)
                }
            }
        } header: {
            Text("Warm CLI Pool")
        } footer: {
            if !pool.processes.isEmpty {
                Text("\(pool.summary.idle) idle · \(pool.summary.busy) busy · \(pool.summary.formattedTotalRss)")
                    .monospacedDigit()
            }
        }
    }

    private func poolDetail(_ process: RemoteCliPoolProcess) -> String {
        let parts: [String?] = [
            "PID \(process.pid)",
            process.state == .busy ? "Busy" : "Idle",
            process.formattedUptime,
            process.formattedRss,
            process.mcpStatus == "none" ? nil : "MCP \(process.mcpStatus)",
        ]
        return parts.compactMap { $0 }.joined(separator: " · ")
    }

    /// One process by its PID, or every idle one.
    private func recycle(pid: Int?) async {
        guard recyclingPID == nil, !recyclingAll else { return }
        if let pid { recyclingPID = pid } else { recyclingAll = true }
        defer {
            recyclingPID = nil
            recyclingAll = false
        }
        do {
            let result = if let pid {
                try await model.remote.providerCliRecycleWarm(pid: pid)
            } else {
                try await model.remote.providerCliRecycleWarm(all: true)
            }
            if let next = try? await model.remote.providerCliPoolStatus() { poolStatus = next }
            Haptics.success()
            model.showToast("arrow.triangle.2.circlepath", result.recycled == 1 ? "Recycled 1 CLI process" : "Recycled \(result.recycled) CLI processes")
        } catch is CancellationError {
            return
        } catch {
            Haptics.error()
            model.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    private func load(refresh: Bool) async {
        let read = UUID()
        latestRead = read
        loading = status == nil
        unsupported = false
        defer { if latestRead == read { loading = false } }
        async let pool = model.remote.providerCliPoolStatus()
        do {
            let next = try await model.remote.updateResponse {
                try await model.remote.updatesStatus(refresh: refresh)
            }
            let nextPool = try? await pool
            guard !Task.isCancelled, latestRead == read else { return }
            let previouslyActive = Set(activeJobs.map(\.id))
            status = next
            poolStatus = nextPool
            for job in next.jobs ?? [] where previouslyActive.contains(job.id) { reportCompletion(job) }
            problem = nil
        } catch is CancellationError {
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            guard !Task.isCancelled, latestRead == read else { return }
            unsupported = true
            status = nil
        } catch {
            guard !Task.isCancelled, latestRead == read else { return }
            problem = error.localizedDescription
        }
    }

    /// On older Macs the original synchronous procedures still return the final result.
    private func submitJob(_ request: RemoteUpdateRequest) async throws -> Bool {
        guard !model.remote.isDemo, status?.jobs != nil else { return false }
        guard let host = model.remote.host?.id, model.remote.isReady else {
            throw RemoteError(code: "HOST_OFFLINE", message: "Connect to your Mac to run updates.")
        }
        let job = try await model.remote.updateResponse {
            try await model.remote.client.startUpdate(request, host: host)
        }
        // Invalidate any status read that started before the acknowledgement.
        latestRead = UUID()
        status?.jobs?.removeAll { $0.id == job.id }
        status?.jobs?.append(job)
        if !job.active {
            reportCompletion(job)
            await load(refresh: true)
        }
        return true
    }

    private func triggerBrowserUpdate(preferHomebrew: Bool) async {
        guard !checkingBrowser else { return }
        checkingBrowser = true
        defer { checkingBrowser = false }
        do {
            if try await submitJob(.browser(preferHomebrew: preferHomebrew)) { return }
            let result = try await model.remote.updateResponse {
                try await model.remote.triggerBrowserUpdate(userInitiated: true, preferHomebrew: preferHomebrew)
            }
            browserMessage = result.message
            Haptics.success()
            model.showToast("arrow.triangle.2.circlepath.circle", result.message)
            await load(refresh: true)
        } catch is CancellationError {
            return
        } catch {
            Haptics.error()
            model.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    private func updateCli(_ cli: RemoteCliUpdateItem) async {
        guard updatingCliID == nil, !updatingAll else { return }
        updatingCliID = cli.id
        defer { updatingCliID = nil }
        do {
            if try await submitJob(.cli(cli.id)) { return }
            let result = try await model.remote.updateResponse {
                try await model.remote.updateCli(cli.id)
            }
            if result.ok {
                Haptics.success()
                let ver = result.newVersion.map { " to \($0)" } ?? ""
                model.showToast("checkmark.circle", "Updated \(cli.product)\(ver)")
            } else {
                Haptics.error()
                model.showToast("exclamationmark.triangle", result.error ?? "Couldn't update \(cli.product).")
            }
            await load(refresh: true)
        } catch is CancellationError {
            return
        } catch {
            Haptics.error()
            model.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    private func updateAllClis(onlyOutdated: Bool) async {
        guard !updatingAll, updatingCliID == nil else { return }
        updatingAll = true
        updatingOnlyOutdated = onlyOutdated
        defer { updatingAll = false }
        do {
            if try await submitJob(.allClis(onlyOutdated: onlyOutdated)) { return }
            let result = try await model.remote.updateResponse {
                try await model.remote.updateAllClis(onlyOutdated: onlyOutdated)
            }
            if result.failed == 0 {
                Haptics.success()
                model.showToast("checkmark.circle", "Updated \(result.updated) CLI(s)")
            } else {
                Haptics.warning()
                model.showToast("exclamationmark.triangle", "Updated \(result.updated); \(result.failed) failed")
            }
            await load(refresh: true)
        } catch is CancellationError {
            return
        } catch {
            Haptics.error()
            model.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }
}

private struct ComputerPlaybooksView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var playbooks: [RemoteComputerPlaybook] = []
    @State private var loading = true
    @State private var problem: String?
    @State private var unsupported = false
    @State private var forgettingID: String?

    private var macName: String { model.remote.host?.name ?? "your Mac" }

    var body: some View {
        Form {
            Group {
                if loading {
                    Section {
                        LoadingSkeleton(.rows, count: 3)
                            .padding(.vertical, 6)
                            .accessibilityLabel("Loading playbooks from \(macName)")
                    }
                } else if unsupported {
                    Section {
                        Text("Update Aux on \(macName) to view and manage Computer Use playbooks.")
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                } else if let problem {
                    Section {
                        VStack(alignment: .leading, spacing: 10) {
                            Text(problem)
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                            Button("Try Again") { Task { await load() } }
                                .font(AuxFont.row)
                        }
                        .padding(.vertical, 4)
                    }
                } else if playbooks.isEmpty {
                    Section {
                        Text("No playbooks saved yet.")
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                    } footer: {
                        Text("Verified Computer Use batches saved on \(macName) appear here so you can review or forget them.")
                    }
                } else {
                    Section {
                        ForEach(playbooks) { playbook in
                            let busy = forgettingID == playbook.id
                            let rowLayout = typeSize.isAccessibilitySize
                                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
                                : AnyLayout(HStackLayout(spacing: 12))
                            rowLayout {
                                HStack(spacing: 12) {
                                    Image(systemName: playbook.kind == .browser ? "globe" : "macwindow")
                                        .font(.system(size: 14, weight: .medium))
                                        .foregroundStyle(palette.inkSecondary)
                                        .frame(width: 22)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(playbook.name)
                                            .font(AuxFont.row)
                                            .foregroundStyle(palette.ink)
                                            .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                                        Text(playbook.displayTarget)
                                            .font(AuxFont.meta)
                                            .foregroundStyle(palette.inkTertiary)
                                            .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                                    }
                                }
                                if !typeSize.isAccessibilitySize { Spacer(minLength: 8) }
                                if busy {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Button("Forget", role: .destructive) {
                                        Task { await forget(playbook) }
                                    }
                                    .buttonStyle(.borderless)
                                    .font(AuxFont.meta)
                                    .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                                }
                            }
                            .swipeActions {
                                Button("Forget", systemImage: "trash", role: .destructive) {
                                    Task { await forget(playbook) }
                                }
                                .disabled(busy)
                            }
                        }
                    } footer: {
                        Text("Playbooks let Aux repeat verified steps on \(macName) with new inputs. Forgetting one removes it on \(macName).")
                    }
                }
            }
            .themedRows()
        }
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .navigationTitle("Computer Use Playbooks")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task(id: "\(model.remote.host?.id ?? ""):\(model.remote.isReady)") { await load() }
    }

    private func load() async {
        loading = playbooks.isEmpty
        problem = nil
        unsupported = false
        defer { loading = false }
        do {
            playbooks = try await model.remote.computerPlaybooks()
        } catch is CancellationError {
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            unsupported = true
            playbooks = []
        } catch {
            problem = error.localizedDescription
        }
    }

    private func forget(_ playbook: RemoteComputerPlaybook) async {
        guard forgettingID == nil else { return }
        forgettingID = playbook.id
        defer { forgettingID = nil }
        do {
            try await model.remote.forgetComputerPlaybook(playbook.id)
            withAnimation(Motion.snappy) { playbooks.removeAll { $0.id == playbook.id } }
            Haptics.close()
        } catch {
            Haptics.error()
            model.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }
}

private extension RemotePushPreferences.Pace {
    var title: String {
        switch self {
        case .every: "None"
        case .fiveMinutes: "5 Minutes"
        case .quarterHour: "15 Minutes"
        case .hour: "1 Hour"
        }
    }

    /// The window in a sentence: "15 minutes".
    var span: String {
        switch self {
        case .every: ""
        case .fiveMinutes: "5 minutes"
        case .quarterHour: "15 minutes"
        case .hour: "hour"
        }
    }
}
