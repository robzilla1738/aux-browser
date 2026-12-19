import AuxRemote
import SwiftUI

/// How you like replies: tone, length, format. Applies to new replies on this device and syncs with your Mac's `AGENTS.md`.
struct ChatCustomizationView: View {
    private enum MacSyncState: Equatable {
        case notPaired
        case loading(hostName: String)
        case ready(account: String, hostID: String, hostName: String, key: String, file: RemoteAgentInstructions, pendingLocalPush: Bool)
        case conflict(account: String, hostID: String, hostName: String, key: String, file: RemoteAgentInstructions, local: String, mac: String)
        case unavailable(hostName: String, message: String)
    }

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var customization = ChatCustomization()
    @State private var macState: MacSyncState = .notPaired
    @State private var saving = false
    @State private var saveError: String?
    @State private var loadNonce = 0

    private var canSave: Bool {
        guard !saving else { return false }
        switch macState {
        case .loading, .conflict: return false
        case .notPaired, .ready, .unavailable: return true
        }
    }

    private var editorDisabled: Bool {
        if saving { return true }
        switch macState {
        case .loading, .conflict: return true
        case .notPaired, .ready, .unavailable: return false
        }
    }

    var body: some View {
        Form {
            Group {
                if case .conflict(let account, let hostID, let hostName, let key, let file, let local, let mac) = macState {
                    Section {
                        conflictCard(hostName: hostName, local: local, mac: mac) { chosen in
                            customization = ChatCustomization(instructions: chosen)
                            macState = .ready(account: account, hostID: hostID, hostName: hostName, key: key, file: file, pendingLocalPush: chosen != mac)
                            saveError = nil
                        }
                    }
                    .themedRows()
                }
                Section {
                    if case .loading(let hostName) = macState {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Loading instructions from \(hostName)…")
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                        }
                        .frame(minHeight: 44)
                    }
                    TextEditor(text: $customization.instructions)
                        .font(AuxFont.body)
                        .frame(minHeight: 180)
                        .disabled(editorDisabled)
                        .accessibilityLabel("Reply instructions")
                } footer: {
                    VStack(alignment: .leading, spacing: 8) {
                        if let saveError {
                            Text(saveError)
                                .foregroundStyle(palette.ink)
                        }
                        footerNote
                    }
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                }
                .themedRows()
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .navigationTitle("Reply Instructions")
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden()
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button("Cancel") { dismiss() }
                    .disabled(saving)
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button(saving ? "Saving…" : "Save") {
                    Task { await save() }
                }
                .fontWeight(.semibold)
                .disabled(!canSave)
            }
        }
        .task(id: "\(model.remote.account ?? "")/\(model.remote.host?.id ?? "")/\(loadNonce)") {
            await load()
        }
        .onChange(of: customization.instructions) {
            saveError = nil
        }
    }

    @ViewBuilder
    private var footerNote: some View {
        switch macState {
        case .notPaired:
            Text("Tone, length or format. Used on this \(Device.kind), and syncs with your Mac once paired.")
        case .loading:
            Text("Reading your Mac’s standing instructions before editing so nothing is overwritten.")
        case .ready(_, _, let hostName, _, _, let pendingLocalPush):
            if pendingLocalPush {
                Text("Edited on this \(Device.kind) since last sync. Tap Save to update \(hostName).")
            } else {
                Text("Tone, length or format. Used here and on \(hostName).")
            }
        case .conflict(_, _, let hostName, _, _, _, _):
            Text("Choose which version to keep before saving to this \(Device.kind) and \(hostName).")
        case .unavailable(let hostName, let message):
            VStack(alignment: .leading, spacing: 6) {
                Text("\(hostName) couldn’t be reached (\(message)). Saving updates this \(Device.kind); open again when \(hostName) is online to sync.")
                Button("Try Again") {
                    loadNonce &+= 1
                }
                .font(AuxFont.row)
                .foregroundStyle(palette.accentColor)
                .buttonStyle(.plain)
                .frame(minHeight: 44, alignment: .leading)
            }
        }
    }

    @ViewBuilder
    private func conflictCard(hostName: String, local: String, mac: String, choose: @escaping (String) -> Void) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "arrow.triangle.2.circlepath")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(palette.accentColor)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text("\(hostName) has different instructions")
                        .font(AuxFont.headline)
                        .foregroundStyle(palette.ink)
                    Text("Pick which version to keep so neither side is overwritten.")
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            previewBlock(title: hostName, text: mac)
            previewBlock(title: "This \(Device.kind)", text: local)
            VStack(alignment: .leading, spacing: 8) {
                conflictAction("Use \(hostName)’s", primary: true) { choose(mac) }
                if !mac.isEmpty && !local.isEmpty {
                    conflictAction("Combine Both", primary: false) { choose(ChatCustomizationSync.combined(mac: mac, local: local)) }
                }
                conflictAction("Keep This \(Device.kind)’s", primary: false) { choose(local) }
            }
        }
        .padding(.vertical, 4)
    }

    private func previewBlock(title: String, text: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(AuxFont.meta)
                .foregroundStyle(palette.inkSecondary)
            Text(text.isEmpty ? "No instructions" : text)
                .font(AuxFont.callout)
                .foregroundStyle(text.isEmpty ? palette.inkSecondary : palette.ink)
                .italic(text.isEmpty)
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func conflictAction(_ title: String, primary: Bool, action: @escaping () -> Void) -> some View {
        Button {
            Haptics.tick()
            action()
        } label: {
            Text(title)
                .font(AuxFont.row)
                .foregroundStyle(primary ? palette.onAccent : palette.ink)
                .frame(maxWidth: .infinity, minHeight: 44)
                .padding(.horizontal, 14)
                .background(primary ? palette.accentColor : palette.ink.opacity(0.08), in: .capsule)
        }
        .buttonStyle(.plain)
    }

    private func load() async {
        customization = model.settings.chatCustomization
        saveError = nil
        guard let account = model.remote.account,
              let host = model.remote.host,
              let key = model.remote.instructionsSyncKey else {
            macState = .notPaired
            return
        }
        let hostID = host.id
        let hostName = host.name
        macState = .loading(hostName: hostName)
        do {
            let file = try await model.remote.readAgentInstructions(account: account, host: hostID)
            guard !Task.isCancelled else { return }
            let localText = model.settings.chatCustomization.cleaned.instructions
            let lastSynced = model.settings.lastSyncedMacInstructions[key]
            switch ChatCustomizationSync.reconcile(local: localText, mac: file.body, lastSynced: lastSynced) {
            case .inSync(let text):
                customization = ChatCustomization(instructions: text)
                model.settings.lastSyncedMacInstructions[key] = text
                macState = .ready(account: account, hostID: hostID, hostName: hostName, key: key, file: file, pendingLocalPush: false)
            case .takeMac(let macText):
                customization = ChatCustomization(instructions: macText)
                model.settings.chatCustomization = ChatCustomization(instructions: macText)
                model.settings.lastSyncedMacInstructions[key] = macText
                macState = .ready(account: account, hostID: hostID, hostName: hostName, key: key, file: file, pendingLocalPush: false)
            case .pushLocal(let local):
                customization = ChatCustomization(instructions: local)
                macState = .ready(account: account, hostID: hostID, hostName: hostName, key: key, file: file, pendingLocalPush: true)
            case .conflict(let local, let mac):
                customization = ChatCustomization(instructions: local)
                macState = .conflict(account: account, hostID: hostID, hostName: hostName, key: key, file: file, local: local, mac: mac)
            }
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            macState = .unavailable(hostName: hostName, message: error.localizedDescription)
        }
    }

    private func save() async {
        guard canSave else { return }
        let cleaned = customization.cleaned
        switch macState {
        case .notPaired, .unavailable:
            model.settings.chatCustomization = cleaned
            Haptics.success()
            dismiss()
        case .ready(let account, let hostID, _, let key, let file, _):
            saving = true
            saveError = nil
            defer { saving = false }
            do {
                try await model.remote.saveAgentInstructions(file, text: cleaned.instructions, account: account, host: hostID)
                model.settings.chatCustomization = cleaned
                model.settings.lastSyncedMacInstructions[key] = cleaned.instructions
                Haptics.success()
                dismiss()
            } catch is CancellationError {
            } catch {
                saveError = error.localizedDescription
            }
        case .loading, .conflict:
            return
        }
    }
}
