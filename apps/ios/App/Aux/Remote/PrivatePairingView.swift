import AuxCore
import AuxRemote
import SwiftUI
import UIKit

/// A paired route to the same Mac and account already selected in Remote Control, or to a Mac paired with this device only.
struct PrivatePairingView: View {
    let client: RemoteControl
    let host: RemoteHost
    /// The Mac turned this phone away: a pairing it holds from before no longer counts.
    var isRequired = false
    @Binding var pendingLink: URL?
    /// The Mac admitted this device.
    var onPaired: () -> Void = {}
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var link = ""
    @State private var working = false
    @State private var error: String?
    @State private var paired = false
    @State private var existing: RemotePairedHost?
    @State private var pairingTask: Task<Void, Never>?
    @State private var scanReset = 0

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 20) {
                    Image(systemName: paired || existing != nil ? "lock.shield.fill" : "qrcode.viewfinder")
                        .font(.system(size: 34, weight: .light))
                        .foregroundStyle(palette.accentColor)
                        .frame(width: 68, height: 68)
                        .glassEffect(.regular, in: .rect(cornerRadius: 20))
                    Text(paired ? "Private connection paired" : "Pair a private connection")
                        .font(AuxFont.display)
                        .foregroundStyle(palette.ink)
                        .multilineTextAlignment(.center)
                    Text(paired ? (host.isLocal ? "This \(Device.kind) reaches \(host.name) on its own network: the same Wi-Fi, LAN or tailnet."
                                   : "This \(Device.kind) reaches \(host.name) on your network or through Aux's sealed relay.")
                         : "Scan the code from Pair phone in Aux › Settings › Developers on \(host.name), then choose Allow there.")
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                    if let existing, !paired {
                        Label("Paired with \(existing.hostName)", systemImage: "checkmark.shield")
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                    }
                    if !paired {
                        ScannerFrame(size: 260, schemes: ["auxremote"], paused: working, resetToken: scanReset) { code in
                            startPairing(code)
                        }
                        PairingLinkField(link: $link) {
                            startPairingText()
                        } onPasteError: { message in
                            error = message
                        }
                        Button(working ? "Waiting for Mac approval…" : "Pair This \(Device.kind)") { startPairingText() }
                            .buttonStyle(.borderedProminent)
                            .disabled(working || link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        if working {
                            Button("Cancel") {
                                Haptics.tap()
                                cancelPairing()
                            }
                            .font(AuxFont.row)
                            .foregroundStyle(palette.inkSecondary)
                            .frame(minHeight: 44)
                        }
                    }
                    if let error {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .font(AuxFont.callout)
                            .foregroundStyle(RemoteTone.error(palette.isDark))
                            .multilineTextAlignment(.center)
                    }
                    if paired {
                        Button("Done") { dismiss() }.buttonStyle(.borderedProminent)
                    }
                }
                .padding(24)
                .frame(maxWidth: Layout.panel)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette) }
            .navigationTitle("Private connection")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Close", systemImage: "xmark") { dismiss() } } }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .task {
            if !isRequired { existing = try? await client.pairedPrivateHost(host.id) }
            startPendingLink()
        }
        .onChange(of: pendingLink) { _, _ in
            startPendingLink()
        }
        .onChange(of: link) { _, _ in if !working { error = nil } }
        .onDisappear { cancelPairing() }
    }

    private func startPendingLink() {
        guard let pendingLink, let invitation = try? RemotePairingInvitation(url: pendingLink), Self.id(of: invitation, for: host) == host.id else { return }
        self.pendingLink = nil
        startPairing(pendingLink)
    }

    private func startPairingText() {
        guard let url = URL(string: link.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            error = RemoteSealError.invalidInvitation.localizedDescription
            scanReset += 1
            return
        }
        startPairing(url)
    }

    private func startPairing(_ url: URL) {
        guard !working else { return }
        pairingTask?.cancel()
        pairingTask = Task { await pair(url) }
    }

    private func cancelPairing() {
        pairingTask?.cancel()
        pairingTask = nil
        if working {
            working = false
            scanReset += 1
        }
    }

    private func pair(_ url: URL) async {
        guard !working else { return }
        working = true
        error = nil
        do {
            let invitation = try RemotePairingInvitation(url: url)
            if host.isLocal {
                // A Mac paired with this device only pairs again the same way, on its own network.
                guard Self.id(of: invitation, for: host) == host.id else { throw RemoteSealError.wrongHost }
                try await client.pairLocalConnection(invitation, phoneName: UIDevice.current.name)
            } else {
                try await client.pairPrivateConnection(invitation, cloudHostID: host.id, phoneName: UIDevice.current.name)
            }
            try Task.checkCancellation()
            paired = true
            onPaired()
            existing = try await client.pairedPrivateHost(host.id)
        } catch {
            guard !Task.isCancelled else { return }
            if !(error is CancellationError) { self.error = error.localizedDescription }
            scanReset += 1
        }
        guard !Task.isCancelled else { return }
        working = false
        pairingTask = nil
    }

    /// The id the app would know the invitation's Mac by, as the kind of pairing `host` is.
    private static func id(of invitation: RemotePairingInvitation, for host: RemoteHost) -> String? {
        host.isLocal ? RemoteControl.localHostID(invitation.hostID) : invitation.relayHostID
    }
}

/// The camera on the Mac's pairing code, for a device that isn't signed in yet. The code goes back to Connect your Mac.
struct PairingScanSheet: View {
    var onCode: (URL) -> Void
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var link = ""
    @State private var error: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 20) {
                    Text("Scan the code from Pair phone in Aux › Settings › Developers on your Mac.")
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                    ScannerFrame(size: 260, schemes: ["auxremote"], onCode: deliver)
                    PairingLinkField(link: $link, submit: submitLink) { message in error = message }
                    if let error {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .font(AuxFont.callout)
                            .foregroundStyle(RemoteTone.error(palette.isDark))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Button("Use Pairing Link", action: submitLink)
                        .buttonStyle(.borderedProminent)
                        .disabled(link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                .padding(24)
                .frame(maxWidth: Layout.panel)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette) }
            .navigationTitle("Scan Pairing Code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Close", systemImage: "xmark") { dismiss() } } }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(34)
        .onChange(of: link) { _, _ in error = nil }
    }

    private func submitLink() {
        guard let url = URL(string: link.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            error = RemoteSealError.invalidInvitation.localizedDescription
            return
        }
        do {
            _ = try RemotePairingInvitation(url: url)
            deliver(url)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func deliver(_ url: URL) {
        dismiss()
        onCode(url)
    }
}

private struct PairingLinkField: View {
    @Binding var link: String
    var submit: () -> Void
    var onPasteError: (String) -> Void
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10)) : AnyLayout(HStackLayout(spacing: 10))
        layout {
            TextField("Pairing link", text: $link, prompt: palette.prompt("Paste or enter the link"))
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .font(AuxFont.callout)
                .submitLabel(.go)
                .onSubmit(submit)
                .frame(minHeight: 44)
            Button(action: paste) {
                Text("Paste")
                    .font(AuxFont.row)
                    .foregroundStyle(palette.accentColor)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Paste pairing link")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .glassEffect(.regular, in: .rect(cornerRadius: 16))
    }

    private func paste() {
        let clipboard = UIPasteboard.general
        guard clipboard.hasURLs || clipboard.hasStrings else {
            onPasteError("Copy the pairing link from your Mac first.")
            return
        }
        guard let text = clipboard.url?.absoluteString ?? clipboard.string else {
            onPasteError("Aux couldn’t read the clipboard. Allow pasting when asked, or enter the link.")
            return
        }
        link = text
    }
}
