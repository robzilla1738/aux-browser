import AuxCore
import AuxRemote
import SwiftUI

/// Choosing the Mac chat's model: searchable, one section per provider under its tile and how the Mac reaches it (said
/// once, not on every row), the model in use first with its effort and Fast mode, and the ones you used lately.
struct ModelPicker: View {
    /// Picks the model the next new chat starts with, whatever chat is open.
    var forNewChat = false

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private struct PendingTransfer {
        let option: RemoteModel
        let context: AgentStore.ModelHistoryTransfer
    }

    @State private var transfer: PendingTransfer?
    @State private var query = ""
    @State private var collapsedProviders: Set<String> = []
    @AppStorage("models.recent") private var recentKeys = ""
    @AppStorage("models.favorites") private var favoriteKeys = ""

    private var remote: RemoteStore { model.remote }
    private var selection: RemoteModelSelection? { model.agent.remoteComposerSelection(forNewChat: forNewChat) }
    private var project: RemoteProject? { model.agent.remoteComposerProject(forNewChat: forNewChat) }
    private var policy: RemoteProject.ModelPolicy? { project?.modelPolicy }
    private var isNewChat: Bool { forNewChat || model.agent.remoteSession == nil }
    private var usesProjectDefault: Bool { isNewChat && policy?.preferred != nil && remote.newChatRequest.model == nil }
    private var canUseProjectDefault: Bool { isNewChat && policy?.hasRules == true && remote.newChatRequest.model != nil }
    private var current: RemoteModel? { remote.model(for: selection) }
    private var searchTerm: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var searching: Bool { !searchTerm.isEmpty }

    var body: some View {
        NavigationStack {
            List {
                if !searching, let current {
                    Section {
                        row(current, showsProvider: current.providerName != nil)
                        if allows(current.provider), !current.selectableThinkingLevels.isEmpty { effortMenu(current) }
                        if allows(current.provider), !current.availableServiceTiers.isEmpty { serviceTierPicker(current) }
                        else if allows(current.provider), current.supportsFastMode { fastModeToggle(current) }
                    } header: {
                        Text(usesProjectDefault ? "Project default" : "In use")
                    }
                }
                if !searching, !isNewChat, let runtime = model.agent.activeProviderRuntime, !runtime.options.isEmpty {
                    Section {
                        ForEach(runtime.options) { option in
                            Picker(option.label, selection: Binding(get: { option.value }, set: { value in
                                Task { await model.agent.setProviderOption(option.id, value: value, generation: runtime.generation) }
                            })) {
                                ForEach(option.choices) { choice in Text(choice.label).tag(choice.value) }
                            }
                            .themedRows()
                        }
                        .disabled(model.agent.changingProviderOption)
                    } header: {
                        Text("\(remote.providerDisplayName(runtime.provider)) Session")
                    }
                }

                if !searching, !favorites.isEmpty {
                    Section("Favorites") { ForEach(favorites, id: \.key) { row($0, showsProvider: true) } }
                }
                if !searching, !recent.isEmpty {
                    Section("Recent") { ForEach(recent, id: \.key) { row($0, showsProvider: true) } }
                }
                if !searching, let project, let policy, policy.hasRules {
                    Section(project.name) {
                        if let preferred = policy.preferred, !usesProjectDefault || current == nil {
                            LabeledContent("Project Default", value: remote.model(for: preferred)?.name ?? preferred.modelId)
                        }
                        if !policy.allowedProviders.isEmpty {
                            Text("Allowed providers: \(policy.allowedProviders.map(remote.providerDisplayName).joined(separator: ", "))")
                                .foregroundStyle(palette.inkSecondary)
                        }
                        if canUseProjectDefault {
                            Button("Use Project Default") { remote.chooseNewChatModel(nil) }
                        }
                    }
                    .themedRows()
                }
                ForEach(groups, id: \.provider) { group in
                    let collapsed = !searching && collapsedProviders.contains(group.provider)
                    Section {
                        if !collapsed {
                            let names = Dictionary(grouping: group.models, by: \.name)
                            ForEach(group.models, id: \.key) { option in
                                // Two models with one name show their ids, except an id that only lowercases the name.
                                row(option, showsModelID: (names[option.name]?.count ?? 0) > 1 && option.id.caseInsensitiveCompare(option.name) != .orderedSame)
                            }
                        }
                    } header: {
                        if searching {
                            providerLabel(group.provider)
                                .accessibilityAddTraits(.isHeader)
                        } else {
                            Button {
                                Haptics.tick()
                                withAnimation(Motion.respectingReduceMotion(.snappy, reduceMotion)) {
                                    if collapsed { collapsedProviders.remove(group.provider) }
                                    else { collapsedProviders.insert(group.provider) }
                                }
                            } label: {
                                HStack(spacing: 12) {
                                    providerLabel(group.provider)
                                    Spacer(minLength: 0)
                                    Image(systemName: collapsed ? "chevron.forward" : "chevron.down")
                                        .font(.system(size: 12, weight: .semibold))
                                        .foregroundStyle(palette.inkSecondary)
                                        .accessibilityHidden(true)
                                }
                                .frame(minHeight: 44)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(.isHeader)
                            .accessibilityLabel(remote.providerDisplayName(group.provider))
                            .accessibilityValue(collapsed ? "Collapsed" : "Expanded")
                            .accessibilityHint(collapsed ? "Shows its models" : "Hides its models")
                        }
                    }
                    .textCase(nil)
                }
                if groups.isEmpty {
                    Text(searching ? "No model matches “\(query)”." :
                         policy?.allowedProviders.isEmpty == false ? "No allowed models are available on your Mac." : "No models are available on your Mac.")
                        .foregroundStyle(palette.inkSecondary)
                        .listRowBackground(Color.clear)
                }
            }
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette) }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search models")
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .navigationTitle("Model")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .alert("Share Chat History?", isPresented: Binding(get: { transfer != nil }, set: { if !$0 { transfer = nil } }),
               presenting: transfer) { request in
            Button("Share History and Switch") { confirm(request) }
            Button("Cancel", role: .cancel) {}
        } message: { request in
            Text("Switching from \(remote.providerDisplayName(request.context.from)) to \(remote.providerDisplayName(request.context.to)) sends this chat’s earlier messages to the new provider so it can continue.")
        }
        #if DEBUG
        .task {
            guard remote.isDemo, UserDefaults.standard.bool(forKey: "AuxNamedCodexTransferDemo") else { return }
            // The model sheet must finish presenting before it can show the confirmation.
            try? await Task.sleep(for: .milliseconds(450))
            guard !Task.isCancelled, !isNewChat,
                  let option = remote.models.first(where: { $0.providerName == "Codex Personal" }),
                  let context = model.agent.modelHistoryTransfer(to: option.provider), model.agent.canSwitchCodexLogin else { return }
            transfer = PendingTransfer(option: option, context: context)
        }
        #endif
        .environment(\.colorScheme, palette.isDark ? .dark : .light)
        .preferredColorScheme(palette.isDark ? .dark : .light)
        .presentationDetents(detents)
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
    }

    /// Tall from the start: the search, favorites and every provider's models in one reach.
    private var detents: Set<PresentationDetent> { [.large] }

    /// Each provider's distinct model IDs, with the current provider first.
    private var groups: [(provider: String, models: [RemoteModel])] {
        let term = searchTerm
        let groups = remote.modelGroups.compactMap { group -> (provider: String, models: [RemoteModel])? in
            guard allows(group.provider) else { return nil }
            var seen = Set<String>()
            let unique = group.models.filter { seen.insert($0.key).inserted }
            let providerHit = !term.isEmpty && remote.providerDisplayName(group.provider).localizedStandardContains(term)
            let shown = term.isEmpty || providerHit ? unique : unique.filter { $0.name.localizedStandardContains(term) || $0.id.localizedStandardContains(term) }
            return shown.isEmpty ? nil : (group.provider, shown)
        }
        guard let provider = current?.provider else { return groups }
        return groups.filter { $0.provider == provider } + groups.filter { $0.provider != provider }
    }

    /// The models you starred that the Mac still offers, other than the one in use.
    private var favorites: [RemoteModel] {
        favoriteKeys.split(separator: "|").compactMap { key in remote.models.first { $0.key == key } }
            .filter { allows($0.provider) && !$0.matches(selection) }
    }

    /// Up to three models picked lately, other than the one in use or a favorite, that the Mac still offers.
    private var recent: [RemoteModel] {
        let starred = Set(favoriteKeys.split(separator: "|").map(String.init))
        return recentKeys.split(separator: "|").compactMap { key in remote.models.first { $0.key == key } }
            .filter { allows($0.provider) && !$0.matches(selection) && !starred.contains($0.key) }
            .prefix(3).map { $0 }
    }

    private func isFavorite(_ option: RemoteModel) -> Bool {
        favoriteKeys.split(separator: "|").contains { $0 == option.key }
    }

    private func toggleFavorite(_ option: RemoteModel) {
        Haptics.tick()
        let keys = favoriteKeys.split(separator: "|").map(String.init).filter { $0 != option.key }
        favoriteKeys = (isFavorite(option) ? keys : keys + [option.key]).joined(separator: "|")
    }

    private func providerLabel(_ provider: String) -> some View {
        HStack(spacing: 8) {
            ProviderTile(provider: provider, size: 18)
            VStack(alignment: .leading, spacing: 1) {
                Text(remote.providerDisplayName(provider))
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                if let subtitle = RemoteProviders.isNamedCodex(provider) ? "Codex CLI" : RemoteProviders.subtitle(for: provider) {
                    Text(subtitle)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                }
            }
        }
    }

    private func effortMenu(_ option: RemoteModel) -> some View {
        let current = option.selection(thinkingLevel: selection?.thinkingLevel).thinkingLevel
        return Menu {
            ForEach(option.selectableThinkingLevels, id: \.self) { level in
                Button { set(option, effort: level) } label: {
                    if level == current { Label(RemoteProviders.thinkingLabel(level), systemImage: "checkmark") }
                    else { Text(RemoteProviders.thinkingLabel(level)) }
                }
            }
        } label: {
            LabeledContent {
                HStack(spacing: 6) {
                    Text(RemoteProviders.thinkingLabel(current))
                    Image(systemName: "chevron.up.chevron.down").imageScale(.small)
                }
                .foregroundStyle(palette.inkSecondary)
            } label: {
                Text("Effort").foregroundStyle(palette.ink)
            }
        }
        .themedRows()
        .accessibilityLabel("Effort")
        .accessibilityValue(RemoteProviders.thinkingLabel(current))
    }

    private func fastModeToggle(_ option: RemoteModel) -> some View {
        let enabled = selection?.fastMode == true
        return Toggle(isOn: Binding(get: { enabled }, set: { set(option, fast: $0) })) {
            VStack(alignment: .leading, spacing: 3) {
                Text("Fast Mode")
                switch option.fastModeState {
                case .available:
                    EmptyView()
                case .unavailable:
                    Text("Unavailable for this model right now.")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                case .cooldown(let retryAt):
                    if let retryAt {
                        Text("Cooling down until \(retryAt.formatted(date: .omitted, time: .shortened)).")
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                    } else {
                        Text("Cooling down. Try again shortly.")
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                    }
                }
            }
        }
        .disabled(!enabled && !option.fastModeState.canEnable)
        .themedRows()
    }

    /// The tier the open chat runs on: what the Mac recorded, else Fast as Priority and anything else as Auto.
    private var serviceTier: String {
        let fallback = selection?.fastMode == true ? "priority" : "auto"
        return isNewChat ? fallback : model.agent.remoteSession?.serviceTier ?? fallback
    }

    private func serviceTierPicker(_ option: RemoteModel) -> some View {
        let tier = serviceTier
        let tiers = option.availableServiceTiers.contains(tier) ? option.availableServiceTiers : [tier] + option.availableServiceTiers
        return Picker("Service Tier", selection: Binding(get: { tier }, set: { value in
            if isNewChat { set(option, fast: value == "priority") } else { model.agent.setRemoteServiceTier(value) }
        })) {
            ForEach(tiers, id: \.self) { Text(Self.serviceTierLabel($0)).tag($0) }
        }
        .foregroundStyle(palette.ink)
        .tint(palette.inkSecondary)
        .themedRows()
    }

    static func serviceTierLabel(_ tier: String) -> String {
        switch tier {
        case "auto": "Auto"
        case "default": "Standard"
        case "priority": "Fast (Priority)"
        case "flex": "Flex"
        default: tier.capitalized
        }
    }

    private func row(_ option: RemoteModel, showsProvider: Bool = false, showsModelID: Bool = false) -> some View {
        let favorite = isFavorite(option)
        return HStack(spacing: 4) {
            Button {
                choose(option)
            } label: {
                HStack(spacing: 10) {
                    if showsProvider { ProviderTile(provider: option.provider, size: 16) }
                    VStack(alignment: .leading, spacing: 3) {
                        Text(option.name)
                            .font(AuxFont.body)
                            .foregroundStyle(palette.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        if showsModelID || (showsProvider && option.providerName != nil) {
                            Text(showsModelID ? option.id : option.providerDisplayName)
                                .font(AuxFont.meta)
                                .foregroundStyle(palette.inkSecondary)
                        }
                    }
                    Spacer(minLength: 8)
                    if option.matches(selection) {
                        Image(systemName: "checkmark")
                            .font(AuxFont.row.weight(.semibold))
                            .foregroundStyle(palette.ink)
                    }
                }
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .disabled(!allows(option.provider) || (!isNewChat && model.agent.modelHistoryTransfer(to: option.provider) != nil && !model.agent.canSwitchCodexLogin))
            .accessibilityAddTraits(option.matches(selection) ? .isSelected : [])
            Button {
                toggleFavorite(option)
            } label: {
                Image(systemName: favorite ? "star.fill" : "star")
                    .font(AuxFont.row)
                    .foregroundStyle(favorite ? palette.ink : palette.inkTertiary)
                    .frame(width: 44, height: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(favorite ? "Remove \(option.name) from Favorites" : "Add \(option.name) to Favorites")
        }
        .themedRows()
    }

    private func allows(_ provider: String) -> Bool { policy?.allows(provider) ?? true }

    private func set(_ option: RemoteModel, effort: String? = nil, fast: Bool? = nil) {
        guard allows(option.provider) else { return }
        guard forNewChat else { return model.agent.setRemoteModel(option, effort: effort, fast: fast) }
        Haptics.tick()
        let carriesFast = selection?.fastMode == true && (option.matches(selection) || option.fastModeState.canEnable)
        remote.chooseNewChatModel(option.selection(thinkingLevel: effort ?? selection?.thinkingLevel, fast: fast ?? carriesFast))
    }

    private func choose(_ option: RemoteModel) {
        if !isNewChat, let context = model.agent.modelHistoryTransfer(to: option.provider) {
            guard model.agent.canSwitchCodexLogin else { return }
            transfer = PendingTransfer(option: option, context: context)
            return
        }
        set(option)
        rememberAndClose(option)
    }

    private func confirm(_ request: PendingTransfer) {
        guard model.agent.modelHistoryTransfer(to: request.option.provider) == request.context, model.agent.canSwitchCodexLogin else {
            model.showToast("exclamationmark.triangle", "This chat changed. Open the model picker again to switch providers.")
            return
        }
        model.agent.setRemoteModel(request.option, confirmedTransfer: request.context)
        rememberAndClose(request.option)
    }

    private func rememberAndClose(_ option: RemoteModel) {
        recentKeys = ([option.key] + recentKeys.split(separator: "|").map(String.init).filter { $0 != option.key }).prefix(6).joined(separator: "|")
        dismiss()
    }
}
