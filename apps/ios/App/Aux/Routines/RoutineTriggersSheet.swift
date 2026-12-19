import AuxRemote
import SwiftUI

/// What starts a Mac routine besides its schedule (a webhook, files changing, git events) and the channel its
/// results go to.
struct RoutineTriggersSheet: View {
    let routine: RemoteRoutine

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var phase = Phase.loading
    @State private var saved: RemoteRoutineTriggers?
    @State private var webhookEnabled = false
    @State private var showsSecret = false
    @State private var rotating = false
    @State private var watchesFiles = false
    @State private var fileFolder = ""
    @State private var patterns = ""
    @State private var debounceMs = 1_500
    @State private var watchesGit = false
    @State private var gitFolder = ""
    @State private var gitEvents: Set<RemoteRoutineTriggers.GitEventKind> = []
    @State private var delivers = false
    @State private var platform = RemoteRoutineChannelDelivery.Platform.slack
    @State private var connectionID = ""
    @State private var threadID = ""
    @State private var saving = false

    private enum Phase: Equatable {
        case loading, unsupported, loaded
        case failed(String)
    }

    private static let debounces = [500, 1_500, 2_000, 5_000]

    private var macName: String { model.remote.host?.name ?? "your Mac" }
    private var switchTint: Color { palette.isDark ? palette.ink.opacity(0.36) : palette.ink }
    private var parsedPatterns: [String] {
        patterns.split(whereSeparator: { $0 == "," || $0.isNewline })
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
    }

    private var canSave: Bool {
        guard phase == .loaded, !saving else { return false }
        if watchesFiles, fileFolder.trimmed.isEmpty || parsedPatterns.isEmpty { return false }
        if watchesGit, gitFolder.trimmed.isEmpty || gitEvents.isEmpty { return false }
        if delivers, connectionID.trimmed.isEmpty || threadID.trimmed.isEmpty { return false }
        return true
    }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    switch phase {
                    case .loading:
                        Section {
                            LoadingSkeleton(.rows, count: 3)
                                .padding(.vertical, 6)
                                .accessibilityLabel("Loading triggers")
                        }
                    case .unsupported:
                        Section {
                            Text("Update Aux on \(macName) to set routine triggers from here.")
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    case .failed(let problem):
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
                    case .loaded:
                        webhookSection
                        fileWatchSection
                        gitSection
                        deliverySection
                    }
                }
                .themedRows()
            }
            .environment(\.defaultMinListRowHeight, 44)
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette) }
            .navigationTitle("Triggers")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if saving {
                        ProgressView()
                    } else {
                        Button("Save") { Task { await save() } }
                            .disabled(!canSave)
                    }
                }
            }
        }
        .tint(palette.ink)
        .interactiveDismissDisabled(saving)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .task { await load() }
    }

    // MARK: Sections

    private var webhookSection: some View {
        Section {
            Toggle("Enable Webhook", isOn: $webhookEnabled)
                .font(AuxFont.body)
                .foregroundStyle(palette.ink)
                .tint(switchTint)
            if let url = saved?.webhook.url, !url.isEmpty {
                copyRow(label: "URL", value: url)
            }
            if let secret = saved?.webhook.secret, !secret.isEmpty {
                HStack(spacing: 4) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Secret")
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                        Text(verbatim: showsSecret ? secret : String(repeating: "•", count: min(secret.count, 24)))
                            .font(AuxFont.code)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .textSelection(.enabled)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityValue(showsSecret ? secret : "Hidden")
                    Spacer(minLength: 4)
                    iconButton(showsSecret ? "eye.slash" : "eye", label: showsSecret ? "Hide Secret" : "Show Secret") {
                        Haptics.tick()
                        showsSecret.toggle()
                    }
                    iconButton("doc.on.doc", label: "Copy Secret") { copy(secret) }
                }
                Button {
                    Task { await rotateSecret() }
                } label: {
                    HStack {
                        Label("Rotate Secret", systemImage: "arrow.triangle.2.circlepath")
                        Spacer()
                        if rotating { ProgressView().controlSize(.small) }
                    }
                    .font(AuxFont.row)
                }
                .disabled(rotating || saving)
            }
        } header: {
            Text("Webhook")
        } footer: {
            Text("A POST to this URL with the secret runs the routine.")
        }
    }

    private var fileWatchSection: some View {
        Section {
            Group {
                Toggle("Watch Files", isOn: $watchesFiles)
                    .tint(switchTint)
                    .onChange(of: watchesFiles) { _, on in if on, fileFolder.trimmed.isEmpty { fileFolder = defaultFolder } }
                if watchesFiles {
                    folderField($fileFolder)
                    TextField("Packages/AuxKit/Sources/**/*.swift", text: $patterns, axis: .vertical)
                        .font(AuxFont.code)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .lineLimit(1...5)
                        .accessibilityLabel("File patterns")
                    Picker("Debounce", selection: $debounceMs) {
                        ForEach(debounceOptions, id: \.self) { Text(verbatim: Self.seconds($0)).tag($0) }
                    }
                    .pickerStyle(.menu)
                }
            }
            .font(AuxFont.body)
            .foregroundStyle(palette.ink)
        } header: {
            Text("File Watch")
        } footer: {
            if watchesFiles { Text("Separate patterns with commas or new lines.") }
        }
    }

    private var gitSection: some View {
        Section {
            Group {
                Toggle("Watch Git Events", isOn: $watchesGit)
                    .tint(switchTint)
                    .onChange(of: watchesGit) { _, on in if on, gitFolder.trimmed.isEmpty { gitFolder = defaultFolder } }
                if watchesGit {
                    folderField($gitFolder)
                    ForEach(RemoteRoutineTriggers.GitEventKind.allCases) { kind in
                        Toggle(kind.label, isOn: Binding(
                            get: { gitEvents.contains(kind) },
                            set: { on in if on { gitEvents.insert(kind) } else { gitEvents.remove(kind) } }
                        ))
                        .tint(switchTint)
                    }
                }
            }
            .font(AuxFont.body)
            .foregroundStyle(palette.ink)
        } header: {
            Text("Git Events")
        }
    }

    private var deliverySection: some View {
        Section {
            Group {
                Toggle("Deliver to Channel", isOn: $delivers)
                    .tint(switchTint)
                if delivers {
                    Picker("Platform", selection: $platform) {
                        ForEach(RemoteRoutineChannelDelivery.Platform.allCases) { Text($0.label).tag($0) }
                    }
                    .pickerStyle(.menu)
                    TextField("Connection ID", text: $connectionID)
                        .font(AuxFont.code)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("Channel or Thread ID", text: $threadID)
                        .font(AuxFont.code)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
            }
            .font(AuxFont.body)
            .foregroundStyle(palette.ink)
        } header: {
            Text("Channel Delivery")
        } footer: {
            if delivers { Text("Each run’s result is posted there.") }
        }
    }

    // MARK: Parts

    private func folderField(_ text: Binding<String>) -> some View {
        TextField("Folder on \(macName)", text: text)
            .font(AuxFont.code)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .accessibilityLabel("Folder")
    }

    private func copyRow(label: String, value: String) -> some View {
        HStack(spacing: 4) {
            VStack(alignment: .leading, spacing: 2) {
                Text(label)
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                Text(verbatim: value)
                    .font(AuxFont.code)
                    .foregroundStyle(palette.ink)
                    .lineLimit(2)
                    .truncationMode(.middle)
                    .textSelection(.enabled)
            }
            .accessibilityElement(children: .combine)
            Spacer(minLength: 4)
            iconButton("doc.on.doc", label: "Copy \(label)") { copy(value) }
        }
    }

    private func iconButton(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(palette.ink)
                .frame(width: 44, height: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(label)
    }

    private var debounceOptions: [Int] {
        Self.debounces.contains(debounceMs) ? Self.debounces : (Self.debounces + [debounceMs]).sorted()
    }

    /// A new watch starts in the routine's project folder.
    private var defaultFolder: String {
        model.remote.project(routine.projectID)?.workspacePath ?? (fileFolder.isEmpty ? gitFolder : fileFolder)
    }

    static func seconds(_ milliseconds: Int) -> String {
        "\((Double(milliseconds) / 1_000).formatted(.number.precision(.fractionLength(0...1))))s"
    }

    // MARK: Actions

    private func load() async {
        guard model.remote.isDemo || model.remote.isReady else {
            phase = .failed("Connect to \(macName) to see this routine’s triggers.")
            return
        }
        phase = .loading
        do {
            guard let triggers = try await model.remote.routineTriggers(routineID: routine.id) else {
                phase = .unsupported
                return
            }
            apply(triggers)
            phase = .loaded
        } catch is CancellationError {
        } catch let error as RemoteError where error.isUnsupported {
            phase = .unsupported
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    private func apply(_ triggers: RemoteRoutineTriggers) {
        saved = triggers
        webhookEnabled = triggers.webhook.enabled
        watchesFiles = triggers.fileWatch?.enabled ?? false
        fileFolder = triggers.fileWatch?.cwd ?? ""
        patterns = triggers.fileWatch?.patterns.joined(separator: "\n") ?? ""
        debounceMs = triggers.fileWatch?.debounceMs ?? 1_500
        watchesGit = triggers.gitEvent?.enabled ?? false
        gitFolder = triggers.gitEvent?.cwd ?? ""
        gitEvents = Set(triggers.gitEvent?.events ?? [.commit])
        delivers = triggers.channelDelivery?.enabled ?? false
        platform = triggers.channelDelivery?.platform ?? .slack
        connectionID = triggers.channelDelivery?.connectionID ?? ""
        threadID = triggers.channelDelivery?.transportThreadID ?? ""
    }

    private func rotateSecret() async {
        guard !rotating else { return }
        rotating = true
        defer { rotating = false }
        do {
            let next = try await model.remote.setRoutineTriggers(routineID: routine.id, webhookEnabled: webhookEnabled, rotateWebhookSecret: true)
            saved?.webhook = next.webhook
            showsSecret = true
            Haptics.success()
            model.showToast("arrow.triangle.2.circlepath", "Secret rotated")
        } catch {
            Haptics.error()
            model.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    /// Keeps a section's setup when it's only switched off; clears one emptied out.
    private func save() async {
        guard canSave else { return }
        saving = true
        defer { saving = false }
        let fileCwd = fileFolder.trimmed
        let gitCwd = gitFolder.trimmed
        let connection = connectionID.trimmed
        let thread = threadID.trimmed
        let fileWatch = fileCwd.isEmpty ? nil : RemoteRoutineTriggers.FileWatch(
            enabled: watchesFiles, cwd: fileCwd, patterns: parsedPatterns, debounceMs: debounceMs)
        let selectedGitEvents = RemoteRoutineTriggers.GitEventKind.allCases.filter { gitEvents.contains($0) }
        let gitEvent = (gitCwd.isEmpty || selectedGitEvents.isEmpty) ? nil : RemoteRoutineTriggers.GitEvent(
            enabled: watchesGit, cwd: gitCwd,
            events: selectedGitEvents,
            pollIntervalMs: saved?.gitEvent?.pollIntervalMs ?? 10_000)
        let delivery = connection.isEmpty || thread.isEmpty ? nil : RemoteRoutineChannelDelivery(
            enabled: delivers, connectionID: connection, transportThreadID: thread,
            transportChannelID: saved?.channelDelivery?.transportChannelID, platform: platform)
        do {
            let next = try await model.remote.setRoutineTriggers(
                routineID: routine.id,
                webhookEnabled: webhookEnabled,
                fileWatch: fileWatch, clearFileWatch: fileWatch == nil && saved?.fileWatch != nil,
                gitEvent: gitEvent, clearGitEvent: gitEvent == nil && saved?.gitEvent != nil,
                channelDelivery: delivery, clearChannelDelivery: delivery == nil && saved?.channelDelivery != nil
            )
            apply(next)
            Haptics.success()
            model.showToast("bolt.badge.clock", "Triggers saved")
            dismiss()
        } catch {
            Haptics.error()
            model.showToast("exclamationmark.triangle", error.localizedDescription)
        }
    }

    private func copy(_ value: String) {
        UIPasteboard.general.string = value
        Haptics.success()
        model.showToast("doc.on.doc", "Copied")
    }
}

private extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}
