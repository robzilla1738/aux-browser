import AuxCore
import AuxRemote
import SwiftUI

/// Transfers a live coding thread (transcript, branch, and optional uncommitted working tree)
/// to another paired Mac or SSH machine, with 1-tap rollback support.
struct RemoteHandoffSheet: View {
    let session: RemoteSession

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var selectedTargetID: String = ""
    @State private var includeWorkingTree = true
    @State private var remotePath = ""
    @State private var archiveSource = false
    @State private var preview: RemoteHandoffPreview?
    @State private var loadingPreview = false
    @State private var sending = false
    @State private var rollingBack = false
    @State private var result: RemoteHandoffResult?
    @State private var rolledBack = false
    @State private var problem: String?

    private var targets: [RemoteHandoffTarget] {
        model.remote.handoffTargets.filter(\.available)
    }

    private var selectedTarget: RemoteHandoffTarget? {
        targets.first { $0.id == selectedTargetID } ?? targets.first
    }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    if let result {
                        receiptSection(result)
                    } else {
                        targetSection
                        optionsSection
                        previewSection
                        if let problem {
                            Section {
                                Label(problem, systemImage: "exclamationmark.triangle")
                                    .font(AuxFont.callout)
                                    .foregroundStyle(RemoteTone.error(palette.isDark))
                            }
                        }
                        Section {
                            Button {
                                Task { await transfer() }
                            } label: {
                                Label("Transfer Thread", systemImage: "arrow.right.circle")
                                    .font(AuxFont.row)
                                    .opacity(sending ? 0 : 1)
                                    .overlay { if sending { ProgressView().controlSize(.small) } }
                                    .frame(maxWidth: .infinity, minHeight: 44)
                                    .contentShape(.rect)
                            }
                            .disabled(sending || selectedTarget == nil || preview?.withinLimit == false)
                        }
                    }
                }
                .themedRows()
            }
            .scrollContentBackground(.hidden)
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
            .navigationTitle("Continue on Another Machine")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }
                }
            }
        }
        .tint(palette.ink)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .preferredColorScheme(palette.colorScheme)
        .task {
            await model.remote.refreshHandoffTargets()
            if selectedTargetID.isEmpty, let first = targets.first?.id {
                selectedTargetID = first
            }
            await loadPreview()
        }
        .onChange(of: includeWorkingTree) { _, _ in
            Task { await loadPreview() }
        }
    }

    private var targetSection: some View {
        Section("Destination") {
            if targets.isEmpty {
                Text("No other Mac or SSH machine is reachable right now.")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
            }
            ForEach(targets) { target in
                let chosen = selectedTarget?.id == target.id
                Button {
                    Haptics.tick()
                    selectedTargetID = target.id
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: target.kind == .ssh ? "server.rack" : "macbook")
                            .font(.system(size: 16, weight: .medium))
                            .foregroundStyle(palette.inkSecondary)
                            .frame(width: 24)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(target.name)
                                .font(AuxFont.row)
                                .foregroundStyle(palette.ink)
                            let detail = [target.route, target.detail].compactMap { $0 }.joined(separator: " · ")
                            if !detail.isEmpty {
                                Text(detail)
                                    .font(AuxFont.meta)
                                    .foregroundStyle(palette.inkSecondary)
                                    .lineLimit(1)
                            }
                        }
                        Spacer(minLength: 8)
                        Image(systemName: "checkmark")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(palette.accentColor)
                            .opacity(chosen ? 1 : 0)
                            .accessibilityHidden(true)
                    }
                    .frame(minHeight: 44)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
                .accessibilityValue(target.kind == .ssh ? "SSH machine" : "Mac")
                .accessibilityAddTraits(chosen ? [.isButton, .isSelected] : .isButton)
            }
            if selectedTarget?.kind == .ssh {
                TextField("Remote path (optional)", text: $remotePath, prompt: palette.prompt("Remote path (optional)"))
                    .font(AuxFont.code)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            }
        }
    }

    private var optionsSection: some View {
        Section("Transfer") {
            Toggle("Include Uncommitted Changes", isOn: $includeWorkingTree)
                .font(AuxFont.callout)
            Toggle("Archive Copy on \(model.macName)", isOn: $archiveSource)
                .font(AuxFont.callout)
        }
        .toggleStyle(AuxSwitchToggleStyle(tint: palette.controlTintColor))
    }

    @ViewBuilder
    private var previewSection: some View {
        Section("Bundle Summary") {
            if loadingPreview {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Inspecting thread and repository…")
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                }
            } else if let preview {
                summaryRow("Messages", value: "\(preview.messageCount)")
                if let branch = preview.branch {
                    summaryRow("Branch", value: branch, mono: true)
                }
                if includeWorkingTree, preview.hasGitRepo {
                    let changes = preview.dirtyCount + preview.untrackedCount
                    summaryRow("Uncommitted Files", value: changes == 0 ? "Clean" : "\(changes)")
                }
                summaryRow("Estimated Size", value: Int64(preview.estimatedBytes).formatted(.byteCount(style: .file)))
                if !preview.withinLimit {
                    Text("Bundle exceeds transfer limit (\(Int64(preview.maxBytes).formatted(.byteCount(style: .file)))). Turn off uncommitted changes to continue.")
                        .font(AuxFont.meta)
                        .foregroundStyle(RemoteTone.error(palette.isDark))
                }
            }
        }
    }

    private func receiptSection(_ receipt: RemoteHandoffResult) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Image(systemName: rolledBack ? "arrow.uturn.backward.circle" : "checkmark.circle.fill")
                        .font(.system(size: 18, weight: .semibold))
                        .foregroundStyle(rolledBack ? palette.inkSecondary : RemoteTone.attention(palette.isDark))
                    Text(rolledBack ? "Transfer Rolled Back" : "Transferred to \(receipt.targetName)")
                        .font(AuxFont.headline)
                        .foregroundStyle(palette.ink)
                }
                if !rolledBack {
                    Text("Sent \(Int64(receipt.bytesTransferred).formatted(.byteCount(style: .file))). You can pick up this thread on \(receipt.targetName).")
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                    if let path = receipt.remotePath {
                        Text(path)
                            .font(AuxFont.code)
                            .foregroundStyle(palette.inkTertiary)
                            .textSelection(.enabled)
                    }
                }
            }
            .padding(.vertical, 4)
            if receipt.canRollback && !rolledBack {
                Button(role: .destructive) {
                    Task { await rollback(receipt.handoffID) }
                } label: {
                    Label("Undo Transfer", systemImage: "arrow.uturn.backward")
                        .opacity(rollingBack ? 0 : 1)
                        .overlay(alignment: .leading) { if rollingBack { ProgressView().controlSize(.small) } }
                }
                .disabled(rollingBack)
            }
            Button("Done") { dismiss() }
                .font(AuxFont.row)
        }
    }

    private func summaryRow(_ label: String, value: String, mono: Bool = false) -> some View {
        HStack {
            Text(label)
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
            Spacer(minLength: 8)
            Text(value)
                .font(mono ? AuxFont.code : AuxFont.callout)
                .monospacedDigit()
                .foregroundStyle(palette.ink)
                .lineLimit(1)
                .truncationMode(.middle)
        }
    }

    private func loadPreview() async {
        loadingPreview = true
        problem = nil
        defer { loadingPreview = false }
        do {
            preview = try await model.remote.prepareHandoff(sessionID: session.id, includeWorkingTree: includeWorkingTree)
        } catch {
            problem = error.localizedDescription
        }
    }

    private func transfer() async {
        guard let target = selectedTarget else { return }
        sending = true
        problem = nil
        defer { sending = false }
        do {
            let cleanPath = remotePath.trimmingCharacters(in: .whitespacesAndNewlines)
            let receipt = try await model.remote.sendHandoff(
                sessionID: session.id,
                target: target,
                remotePath: cleanPath.isEmpty ? nil : cleanPath,
                includeWorkingTree: includeWorkingTree,
                archiveSource: archiveSource
            )
            Haptics.success()
            withAnimation(Motion.snappy) { result = receipt }
        } catch {
            Haptics.error()
            problem = error.localizedDescription
        }
    }

    private func rollback(_ handoffID: String) async {
        rollingBack = true
        problem = nil
        defer { rollingBack = false }
        do {
            try await model.remote.rollbackHandoff(handoffID: handoffID)
            Haptics.success()
            withAnimation(Motion.snappy) { rolledBack = true }
            model.showToast("arrow.uturn.backward", "Transfer rolled back")
        } catch {
            Haptics.error()
            problem = error.localizedDescription
        }
    }
}
