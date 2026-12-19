import SwiftUI

/// Names the worktree a new coding chat starts in, and optionally the branch it starts from: a small sheet with two
/// fields in place of an alert used as a form.
struct NewWorktreeSheet: View {
    var save: (String, String?) -> Void
    @State private var branch: String
    @State private var base: String
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @FocusState private var focused: Bool

    init(branch: String, base: String, save: @escaping (String, String?) -> Void) {
        _branch = State(initialValue: branch)
        _base = State(initialValue: base)
        self.save = save
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Branch name (e.g. feat/auth)", text: $branch)
                        .focused($focused)
                    TextField("Base branch (optional)", text: $base)
                } footer: {
                    Text("Starts this chat in its own worktree on your Mac.")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                }
                .font(AuxFont.body)
                .foregroundStyle(palette.ink)
                .tint(palette.ink)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.done)
                .onSubmit(use)
                .themedRows()
            }
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle("New Worktree")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                // As New Project's sheet: close, and a confirm that creates it.
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .close) { dismiss() }.accessibilityLabel("Cancel")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(role: .confirm, action: use)
                        .disabled(branch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityLabel("Create")
                }
            }
        }
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .onAppear { focused = true }
    }

    private func use() {
        let cleanBranch = branch.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanBranch.isEmpty else { return }
        let cleanBase = base.trimmingCharacters(in: .whitespacesAndNewlines)
        save(cleanBranch, cleanBase.isEmpty ? nil : cleanBase)
        dismiss()
    }
}
