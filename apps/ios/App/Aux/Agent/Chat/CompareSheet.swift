import AuxRemote
import SwiftUI

/// One first message to several models at once, a chat each on the Mac, from a new chat's composer: what to ask, and
/// two to four models to ask it.
struct CompareSheet: View {
    /// The most the Mac compares at once (`MAX_COMPARED`).
    static let most = 4

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var chosen: [String] = []
    @State private var starting = false
    @FocusState private var focused: Bool

    private var remote: RemoteStore { model.remote }
    private var policy: RemoteProject.ModelPolicy? { model.agent.remoteComposerProject(forNewChat: true)?.modelPolicy }
    private var ready: Bool { chosen.count >= 2 && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !starting }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    TextField("Ask each model…", text: $text, axis: .vertical)
                        .font(AuxFont.body)
                        .foregroundStyle(palette.ink)
                        .tint(palette.ink)
                        .lineLimit(2...8)
                        .focused($focused)
                }
                .themedRows()
                ForEach(groups, id: \.provider) { group in
                    Section {
                        ForEach(group.models, id: \.key) { option in row(option) }
                    } header: {
                        HStack(spacing: 8) {
                            ProviderTile(provider: group.provider, size: 18)
                            Text(remote.providerDisplayName(group.provider)).font(AuxFont.row).foregroundStyle(palette.ink)
                        }
                        .textCase(nil)
                    }
                    .themedRows()
                }
            }
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .sheetHeader("Compare Models")
            .safeAreaBar(edge: .bottom) {
                VStack(spacing: 10) {
                    // What's still to do reads as a line of its own; the button only ever says what it does.
                    if chosen.count < 2 {
                        Text("Choose 2 to \(Self.most) models")
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                    }
                    Button {
                        start()
                    } label: {
                        if starting { ProgressView() } else { Text(chosen.count < 2 ? "Compare" : "Compare \(chosen.count) Models") }
                    }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(!ready)
                    .opacity(ready || starting ? 1 : 0.4)
                }
                .padding(.top, 8)
                .padding(.horizontal, 20)
                .padding(.bottom, 8)
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .onAppear {
            text = model.agent.draft
            if let current = remote.model(for: model.agent.remoteComposerSelection(forNewChat: true)) { chosen = [current.key] }
        }
    }

    private var groups: [(provider: String, models: [RemoteModel])] {
        remote.modelGroups.compactMap { group in
            guard policy?.allows(group.provider) ?? true else { return nil }
            var seen = Set<String>()
            let unique = group.models.filter { seen.insert($0.key).inserted }
            return unique.isEmpty ? nil : (group.provider, unique)
        }
    }

    private func row(_ option: RemoteModel) -> some View {
        let picked = chosen.contains(option.key)
        return Button {
            Haptics.tick()
            if picked { chosen.removeAll { $0 == option.key } } else if chosen.count < Self.most { chosen.append(option.key) }
        } label: {
            HStack(spacing: 10) {
                Text(option.name)
                    .font(AuxFont.body)
                    .foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                Image(systemName: picked ? "checkmark.circle.fill" : "circle")
                    .font(AuxFont.headline)
                    .foregroundStyle(picked ? palette.ink : palette.inkTertiary)
            }
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(!picked && chosen.count >= Self.most)
        .accessibilityAddTraits(picked ? .isSelected : [])
    }

    private func start() {
        let selections = chosen.compactMap { key in remote.models.first { $0.key == key }?.selection() }
        starting = true
        Task {
            if await model.startCompare(text, models: selections) { dismiss() }
            starting = false
        }
    }
}
