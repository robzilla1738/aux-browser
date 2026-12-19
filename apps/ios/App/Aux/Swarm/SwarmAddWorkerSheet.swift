import AuxRemote
import SwiftUI

/// Adds a worker to a running swarm: a name the board can `@` it by, the brief it starts on, and optionally its own
/// model, workspace and channel.
struct SwarmAddWorkerSheet: View {
    var swarmID: String

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var brief = ""
    @State private var modelKey: String?
    @State private var workspace: RemoteSwarmWorkspaceMode = .inherit
    @State private var channel = "main"
    @FocusState private var nameFocused: Bool

    private static let nameLimit = 24
    private static let reserved: Set<String> = ["all", "here", "you", "aux", "coordinator"]

    private var store: SwarmStore { model.swarm }
    private var detail: SwarmDetail? { store.details[swarmID] }
    private var submitting: Bool { store.isBusy(swarmID, member: "add-worker") }
    private var cleanName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var cleanBrief: String { brief.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var channels: [String] {
        let open = (detail?.channels ?? []).filter { !$0.archived }.map(\.name)
        return ["main"] + open.filter { $0 != "main" }.sorted()
    }

    /// Why the name can't be used yet, or nil when it can.
    private var nameProblem: String? {
        guard !cleanName.isEmpty else { return nil }
        if let first = cleanName.first, !(first.isASCII && (first.isLowercase || first.isNumber)) {
            return "Start with a lowercase letter or digit."
        }
        if cleanName.contains(where: { !($0.isASCII && ($0.isLowercase || $0.isNumber || $0 == "-" || $0 == "_")) }) {
            return "Use lowercase letters, digits, hyphens and underscores."
        }
        if Self.reserved.contains(cleanName) || cleanName.hasPrefix("coordinator-") { return "@\(cleanName) is taken by the board." }
        if detail?.members.contains(where: { $0.name.lowercased() == cleanName }) == true {
            return "There's already a @\(cleanName) in this swarm."
        }
        return nil
    }

    private var canAdd: Bool { !cleanName.isEmpty && !cleanBrief.isEmpty && nameProblem == nil && !submitting }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    Section {
                        TextField("e.g. verifier", text: $name)
                            .font(AuxFont.body)
                            .foregroundStyle(palette.ink)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .focused($nameFocused)
                            .submitLabel(.next)
                            .onChange(of: name) { _, typed in
                                let next = String(typed.lowercased().prefix(Self.nameLimit))
                                if next != typed { name = next }
                            }
                    } header: {
                        Text("Name").font(AuxFont.meta)
                    } footer: {
                        Text(nameProblem ?? "Lowercase letters, digits, hyphens or underscores, up to \(Self.nameLimit). Not all or coordinator.")
                            .font(AuxFont.meta)
                            .foregroundStyle(nameProblem == nil ? palette.inkSecondary : SwarmTone.warning(palette))
                    }
                    Section {
                        TextField("What this worker owns and what done looks like", text: $brief, axis: .vertical)
                            .font(AuxFont.body)
                            .foregroundStyle(palette.ink)
                            .lineLimit(4...10)
                    } header: {
                        Text("Brief").font(AuxFont.meta)
                    }
                    Section {
                        Group {
                            Picker("Model", selection: $modelKey) {
                                Text("Coordinator's model").tag(String?.none)
                                ForEach(model.remote.models, id: \.key) { option in
                                    Text(option.shortName).tag(Optional(option.key))
                                }
                            }
                            .pickerStyle(.navigationLink)
                            Picker("Workspace", selection: $workspace) {
                                ForEach(RemoteSwarmWorkspaceMode.allCases) { mode in
                                    Text(mode.label).tag(mode)
                                }
                            }
                            .pickerStyle(.menu)
                            if channels.count > 1 {
                                Picker("Channel", selection: $channel) {
                                    ForEach(channels, id: \.self) { name in
                                        Text(verbatim: "#\(name)").tag(name)
                                    }
                                }
                                .pickerStyle(.menu)
                            }
                        }
                        .font(AuxFont.body)
                        .foregroundStyle(palette.ink)
                    } footer: {
                        Text(workspace.detail).font(AuxFont.meta)
                    }
                }
                .themedRows()
            }
            .environment(\.defaultMinListRowHeight, 44)
            .scrollContentBackground(.hidden)
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle("Add Worker")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if submitting {
                        ProgressView()
                            .accessibilityLabel("Adding worker")
                    } else {
                        Button("Add", action: add)
                            .disabled(!canAdd)
                    }
                }
            }
        }
        .tint(palette.ink)
        .interactiveDismissDisabled(submitting)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .onAppear { nameFocused = true }
    }

    private func add() {
        guard canAdd else { return }
        let selected = model.remote.models.first { $0.key == modelKey }?.selection()
        Task {
            let ok = await store.addWorker(swarmID, name: cleanName, brief: cleanBrief, model: selected,
                                           workspace: workspace, channels: channel == "main" ? [] : [channel])
            if ok { dismiss() }
        }
    }
}
