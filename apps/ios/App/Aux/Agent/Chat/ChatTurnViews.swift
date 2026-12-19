import AuxRemote
import SwiftUI

/// A server started by this chat. Keep its controls together in Chat actions.
struct ChatDevServerMenu: View {
    let server: RemoteDevServer
    @Environment(AppModel.self) private var model

    var body: some View {
        let agent = model.agent
        let url = server.ports.first.flatMap { URL(string: "http://localhost:\($0)") }
        Menu {
            Section(server.command) {
                if let url, agent.opensMacPreviews {
                    Button("Open \(server.address)", systemImage: "safari") { Task { await agent.openMacLocalLink(url) } }
                }
                if model.remote.features.contains(.devServerStop) {
                    Button("Stop", systemImage: "stop.circle") { Task { await agent.stopDevServer(server) } }
                }
                if (url == nil || !agent.opensMacPreviews) && !model.remote.features.contains(.devServerStop) {
                    Text(server.address)
                }
            }
        } label: {
            Label(server.address, systemImage: "server.rack")
        }
        .disabled(agent.stoppingDevServers.contains(server.id))
        .accessibilityLabel("Dev server, \(server.address)")
    }
}

/// What the chat's last turn changed, at its end: "4 files changed +42 −7", opening that turn's diff.
struct TurnChangesCard: View {
    let session: RemoteSession
    /// The turn it's about, so a new turn reads its changes again.
    let turn: String
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var files: [RemoteChangedFile] = []
    @State private var reviewing: RemoteSession?

    var body: some View {
        // A stack, not a Group: an empty Group is no view at all, and its task would never run to find the files.
        VStack(spacing: 0) {
            if !files.isEmpty {
                Button {
                    Haptics.open()
                    reviewing = session
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "plus.forwardslash.minus")
                            .font(AuxFont.row.weight(.medium))
                            .foregroundStyle(palette.inkSecondary)
                        // One text, so at the largest sizes it wraps as a line rather than word by word.
                        let plus = Text("+\(added)").font(AuxFont.meta.weight(.medium))
                        let minus = Text("−\(removed)").font(AuxFont.meta.weight(.medium)).foregroundStyle(palette.inkSecondary)
                        Text("\(summary)  \(plus)  \(minus)")
                            .font(AuxFont.row)
                            .foregroundStyle(palette.ink)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Image(systemName: "chevron.forward")
                            .font(AuxFont.label.weight(.semibold))
                            .foregroundStyle(palette.inkTertiary)
                    }
                    .monospacedDigit()
                    .padding(.horizontal, 14)
                    .frame(minHeight: 48)
                    .background(palette.ink.opacity(palette.isDark ? 0.06 : 0.04), in: .rect(cornerRadius: 16, style: .continuous))
                    .contentShape(.rect)
                }
                .buttonStyle(.pressable)
                .accessibilityElement(children: .combine)
                .accessibilityLabel("\(summary), \(added) lines added, \(removed) removed")
                .accessibilityHint("Opens this turn’s changes")
                .transition(.opacity)
            }
        }
        .task(id: "\(session.id)/\(turn)") { await load() }
        .sheet(item: $reviewing) { session in
            RemoteChangesSheet(session: session)
                .environment(model)
                .environment(\.palette, palette)
        }
    }

    private var summary: String { files.count == 1 ? "1 file changed" : "\(files.count) files changed" }
    private var added: Int { files.compactMap(\.added).reduce(0, +) }
    private var removed: Int { files.compactMap(\.removed).reduce(0, +) }

    private func load() async {
        // A folder that isn't a repository, or a Mac without the diff, just has no card.
        let list = try? await model.remote.changeList(of: session.id, scope: .latestTurn)
        guard !Task.isCancelled else { return }
        withAnimation(.easeOut(duration: 0.18)) { files = list?.files ?? [] }
    }
}
