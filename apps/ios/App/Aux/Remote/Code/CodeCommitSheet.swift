import AuxRemote
import SwiftUI

/// Commits a chat's changes the way the Mac does: every changed file chosen to start, any left out, a message written
/// or drafted from the chosen files (left blank, the chat's model writes it as it commits), then commit alone, commit and push, or commit, push and open a pull request.
struct CodeCommitSheet: View {
    let session: RemoteSession
    let committed: (RemoteGitResult) -> Void

    /// What goes in: exactly what's staged in git's index (hunks staged from Changes or on the Mac), or the files chosen here.
    enum Scope: Hashable {
        case staged, files
    }

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.dismiss) private var dismiss
    @State private var preview: RemoteCommitPreview?
    @State private var chosen: Set<String> = []
    @State private var scope = Scope.files
    @State private var message = ""
    @State private var followUp = RemoteCommitFollowUp.none
    @State private var drafting = false
    @State private var committing = false
    @State private var problem: String?
    @FocusState private var editingMessage: Bool

    /// The paths to send: nil when every file is chosen, so the Mac commits the whole tree it showed.
    static func paths(chosen: Set<String>, of preview: RemoteCommitPreview) -> [String]? {
        chosen.count == preview.files.count ? nil : preview.files.map(\.path).filter(chosen.contains)
    }

    private var commitsStaged: Bool { scope == .staged && preview?.stagedFiles.isEmpty == false }
    private var canCommit: Bool { !committing && (commitsStaged || !chosen.isEmpty) }

    /// The scope the Mac commits or summarizes.
    private func remoteScope(of preview: RemoteCommitPreview) -> RemoteCommitScope {
        if commitsStaged { return .staged }
        return Self.paths(chosen: chosen, of: preview).map(RemoteCommitScope.paths) ?? .all
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    TextField("Message", text: $message, prompt: palette.prompt("Leave blank and the chat writes one"), axis: .vertical)
                        .font(AuxFont.body)
                        .lineLimit(2...6)
                        .focused($editingMessage)
                    Button {
                        Task { await draftMessage() }
                    } label: {
                        HStack(spacing: 8) {
                            if drafting {
                                RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: 14, height: 14)
                            } else {
                                Image(systemName: "text.badge.plus").accessibilityHidden(true)
                            }
                            Text(drafting ? "Writing…" : "Write Message")
                        }
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                        .frame(minHeight: 44)
                    }
                    .disabled(drafting || preview == nil || (!commitsStaged && chosen.isEmpty))
                } header: {
                    Text("Message")
                }

                if let preview, !preview.stagedFiles.isEmpty {
                    Section {
                        let picker = Picker("Scope", selection: $scope) {
                            Text("Staged Changes (\(preview.stagedFiles.count))").tag(Scope.staged)
                            Text("Selected Files").tag(Scope.files)
                        }
                        Group {
                            if typeSize.isAccessibilitySize { picker.pickerStyle(.menu) } else { picker.pickerStyle(.segmented) }
                        }
                        .font(AuxFont.row)
                        .frame(minHeight: 44)
                        .onChange(of: scope) { Haptics.tick() }
                    } header: {
                        Text("Scope")
                    }
                }

                Section {
                    Picker("Then", selection: $followUp) {
                        Text("Commit Only").tag(RemoteCommitFollowUp.none)
                        Text("Commit and Push").tag(RemoteCommitFollowUp.push)
                        Text("Commit, Push and Open Pull Request").tag(RemoteCommitFollowUp.pullRequest)
                    }
                    .pickerStyle(.menu)
                    .font(AuxFont.row)
                    .onChange(of: followUp) { Haptics.tick() }
                }

                if let preview, commitsStaged {
                    Section {
                        ForEach(preview.stagedFiles, id: \.self) { path in stagedRow(path) }
                    } header: {
                        Text(preview.stagedFiles.count == 1 ? "1 Staged File" : "\(preview.stagedFiles.count) Staged Files")
                    }
                } else if let preview {
                    Section {
                        ForEach(preview.files, id: \.path) { file in fileRow(file) }
                    } header: {
                        HStack {
                            Text(preview.files.count == 1 ? "1 File" : "\(chosen.count) of \(preview.files.count) Files")
                            Spacer()
                            Button(chosen.count == preview.files.count ? "Choose None" : "Choose All") {
                                Haptics.tick()
                                chosen = chosen.count == preview.files.count ? [] : Set(preview.files.map(\.path))
                            }
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.ink)
                            .textCase(nil)
                            .frame(minHeight: 44)
                        }
                    }
                } else if problem == nil {
                    Section {
                        HStack(spacing: 8) {
                            RemoteSpinner(color: palette.inkSecondary, lineWidth: 1.5).frame(width: 14, height: 14)
                            Text("Reading the changes…").font(AuxFont.callout).foregroundStyle(palette.inkSecondary)
                        }
                        .frame(minHeight: 44)
                    }
                }

                if let problem {
                    Section {
                        Label(problem, systemImage: "exclamationmark.triangle")
                            .font(AuxFont.callout)
                            .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .themedRows()
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle("Commit Changes")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if committing {
                        RemoteSpinner(color: palette.ink, lineWidth: 1.5).frame(width: 16, height: 16)
                            .accessibilityLabel("Committing")
                    } else {
                        Button("Commit") { Task { await commit() } }
                            .fontWeight(.semibold)
                            .disabled(!canCommit)
                    }
                }
            }
            .task { await load() }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(palette.colorScheme)
        .tint(palette.ink)
        .usesFullWidth()
    }

    private func fileRow(_ file: RemoteCommitPreview.File) -> some View {
        let isChosen = chosen.contains(file.path)
        return Button {
            Haptics.tick()
            if isChosen { chosen.remove(file.path) } else { chosen.insert(file.path) }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: isChosen ? "checkmark.circle.fill" : "circle")
                    .font(AuxFont.headline)
                    .foregroundStyle(isChosen ? palette.ink : palette.inkTertiary)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(file.name)
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                        .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                        .truncationMode(.middle)
                    let folder = file.folder
                    let detail = [Self.statusLabel(file), folder.isEmpty ? nil : folder].compactMap { $0 }.joined(separator: " · ")
                    if !detail.isEmpty {
                        Text(detail)
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary)
                            .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                            .truncationMode(.head)
                    }
                }
                Spacer(minLength: 0)
            }
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isChosen ? [.isSelected, .isButton] : .isButton)
        .accessibilityHint(isChosen ? "Leaves this file out of the commit" : "Includes this file in the commit")
    }

    private func stagedRow(_ path: String) -> some View {
        let parts = path.split(separator: "/").map(String.init)
        let name = parts.last ?? path
        let folder = parts.dropLast().joined(separator: "/")
        let status = preview?.files.first { $0.path == path }.flatMap(Self.statusLabel)
        let detail = [status, folder.isEmpty ? nil : folder].compactMap { $0 }.joined(separator: " · ")
        return HStack(spacing: 12) {
            Image(systemName: "plus.circle")
                .font(AuxFont.headline)
                .foregroundStyle(palette.inkSecondary)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(name)
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                    .truncationMode(.middle)
                if !detail.isEmpty {
                    Text(detail)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                        .truncationMode(.head)
                }
            }
            Spacer(minLength: 0)
        }
        .frame(minHeight: 44)
        .accessibilityElement(children: .combine)
        .accessibilityValue("Staged")
    }

    private static func statusLabel(_ file: RemoteCommitPreview.File) -> String? {
        switch file.status {
        case .added: "New"
        case .deleted: "Deleted"
        case .renamed: file.previous.map { "Renamed from \($0.split(separator: "/").last.map(String.init) ?? $0)" } ?? "Renamed"
        case .modified: nil
        }
    }

    private func load() async {
        problem = nil
        do {
            let loaded = try await model.remote.commitPreview(of: session.id)
            let paths = Set(loaded.files.map(\.path))
            // After the checkout changed under a commit, the files still there keep the choice made for them.
            chosen = preview == nil ? paths : chosen.intersection(paths)
            // Staged changes are what to commit when there are any, as git commits them; with none staged, the files.
            if preview == nil || loaded.stagedFiles.isEmpty { scope = loaded.stagedFiles.isEmpty ? .files : .staged }
            preview = loaded
            if loaded.files.isEmpty { problem = "There’s nothing to commit." }
        } catch is CancellationError {
            return
        } catch {
            problem = error.localizedDescription
        }
    }

    private func draftMessage() async {
        guard let preview else { return }
        drafting = true
        defer { drafting = false }
        do {
            message = try await model.remote.suggestCommitMessage(of: session.id, scope: remoteScope(of: preview), revision: preview.revision)
            Haptics.tick()
        } catch is CancellationError {
            return
        } catch {
            Haptics.error()
            problem = error.localizedDescription
        }
    }

    private func commit() async {
        guard let preview else { return }
        editingMessage = false
        committing = true
        problem = nil
        defer { committing = false }
        do {
            let result = try await model.remote.commit(session.id, scope: remoteScope(of: preview), revision: preview.revision,
                                                       message: message.trimmingCharacters(in: .whitespacesAndNewlines), then: followUp)
            Haptics.success()
            var parsed = RemoteGitResult.commit(result)
            if followUp == .push, parsed.url == nil { parsed.message = parsed.message.replacingOccurrences(of: "Committed", with: "Committed and pushed") }
            committed(parsed)
            dismiss()
        } catch is CancellationError {
            return
        } catch {
            Haptics.error()
            if (error as? RemoteError)?.code == "CONFLICT" { await load() }
            problem = error.localizedDescription
        }
    }
}
